import { 
  collection, 
  doc, 
  getDocs, 
  getDoc,
  setDoc, 
  updateDoc,
  deleteDoc,
  deleteField,
  writeBatch, 
  runTransaction,
  increment,
  arrayUnion,
  onSnapshot, 
  query, 
  where,
  orderBy,
  limit,
  Timestamp,
  Unsubscribe 
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import { FirebaseAuthService } from './firebaseAuthService';
import { 
  StorageService, 
  STORAGE_KEYS, 
  isMockProduct, 
  isMockStaffUser, 
  MOCK_STAFF_IDS,
  isMockPurchase,
  isMockExpense,
  isMockCustomer,
  isMockSupplier,
  isMockAnnouncement,
  isMockStockTransfer,
  isMockCashDrawer,
  isMockAuditLog
} from '../utils/storage';
import {
  extractLegacySecretsFromSettings,
  hasLegacySecretsInSettings,
  sanitizeOwnerSecretsVault,
  stripSensitiveSecretsFromSettings,
} from '../utils/secretSanitizer';
import { 
  Product, 
  Sale, 
  PurchaseRecord, 
  PurchaseItem,
  ImeiPair,
  Customer, 
  ExpenseRecord, 
  ExpenseCategoryItem,
  ShopSettings, 
  OwnerSecretsVault,
  StaffUser, 
  Supplier,
  CreditSaleRecord,
  CreditRepaymentRecord,
  PreOrder,
  StockAdjustment,
  PriceChangeRecord,
  StockAuditSession,
  DamageLog,
  Announcement,
  ChatChannel,
  ChatMessage,
  CashDrawerRecord,
  RolePermissions,
  StaffRole,
  PersonalWallet,
  PersonalTransaction,
  PersonalBudget,
  PersonalSavingsGoal,
  PersonalDebtIOU,
  FacebookAdPostRecord,
  AuditLogEntry,
  StoreLocation,
  BranchInventory,
  StockTransfer,
  MonthlyCapitalSnapshot,
  CapitalCashTransfer,
  FocDistributionRecord
} from '../types';
import { findExactVariantMatch, normalizeVariantText } from '../utils/variantUtils';
import { canonicalCategory, isPhoneCategory } from '../data/categoryTaxonomy';
import { toMmtDateString } from '../utils/formatters';

export const PENDING_AUDIT_LOGS_KEY = 'pending_audit_logs';

export interface FirestoreSyncStatus {
  isConnected: boolean;
  isSyncing: boolean;
  lastSyncedAt: Date | null;
  error: string | null;
  pendingAuditLogsCount?: number;
}

/**
 * Sanitizes data for Firestore by stripping undefined values and converting invalid fields.
 */
function sanitizeForFirestore<T>(data: T): any {
  if (data === null || data === undefined) return null;
  return JSON.parse(JSON.stringify(data, (key, value) => {
    return value === undefined ? null : value;
  }));
}

const AUDIT_LOG_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180 days

/**
 * Converts an expireAt value (ISO string, Date, Firestore Timestamp, or serialized { seconds, nanoseconds })
 * into a native Firestore Timestamp so Firestore's backend TTL policy can auto-delete expired logs.
 */
function toFirestoreExpireAtTimestamp(rawExpireAt?: unknown): Timestamp {
  if (rawExpireAt instanceof Timestamp) {
    return rawExpireAt;
  }
  if (rawExpireAt && typeof (rawExpireAt as any).toDate === 'function') {
    try {
      const d = (rawExpireAt as any).toDate();
      if (d instanceof Date && !Number.isNaN(d.getTime())) {
        return Timestamp.fromDate(d);
      }
    } catch {
      // fall through
    }
  }
  if (rawExpireAt && typeof rawExpireAt === 'object' && typeof (rawExpireAt as any).seconds === 'number') {
    const sec = Number((rawExpireAt as any).seconds);
    const nsec = Number((rawExpireAt as any).nanoseconds || 0);
    if (Number.isFinite(sec)) {
      return new Timestamp(sec, Number.isFinite(nsec) ? nsec : 0);
    }
  }
  if (typeof rawExpireAt === 'string' && rawExpireAt.trim()) {
    const parsed = new Date(rawExpireAt);
    if (!Number.isNaN(parsed.getTime())) {
      return Timestamp.fromDate(parsed);
    }
  }
  if (rawExpireAt instanceof Date && !Number.isNaN(rawExpireAt.getTime())) {
    return Timestamp.fromDate(rawExpireAt);
  }
  return Timestamp.fromDate(new Date(Date.now() + AUDIT_LOG_TTL_MS));
}

/**
 * Sanitizes an audit/activity log document for Firestore while preserving `expireAt`
 * as a native Firestore Timestamp (applied AFTER JSON sanitization so JSON.stringify never strips its prototype).
 */
function sanitizeAuditLogForFirestore<T extends Record<string, any>>(data: T): Record<string, any> {
  const { expireAt, ...rest } = data;
  return {
    ...sanitizeForFirestore(rest),
    expireAt: toFirestoreExpireAtTimestamp(expireAt),
  };
}

/**
 * Normalizes an audit log read from Firestore so `expireAt` is always a clean ISO string
 * in localStorage and React UI state (compatible with both native Timestamp and legacy string values).
 */
function normalizeAuditLogFromFirestore(raw: any, docId: string): AuditLogEntry {
  const rawExpire = raw?.expireAt;
  let normalizedExpireAt: string | undefined;
  if (typeof rawExpire === 'string') {
    normalizedExpireAt = rawExpire;
  } else if (rawExpire && typeof rawExpire.toDate === 'function') {
    try {
      normalizedExpireAt = rawExpire.toDate().toISOString();
    } catch {
      normalizedExpireAt = undefined;
    }
  } else if (rawExpire && typeof rawExpire === 'object' && typeof rawExpire.seconds === 'number') {
    normalizedExpireAt = new Date(rawExpire.seconds * 1000).toISOString();
  }
  return {
    ...raw,
    id: raw?.id || docId,
    ...(normalizedExpireAt ? { expireAt: normalizedExpireAt } : {}),
  } as AuditLogEntry;
}

export class FirestoreSyncService {
  private static instance: FirestoreSyncService | null = null;
  private statusListeners: Set<(status: FirestoreSyncStatus) => void> = new Set();
  private unsubscribers: Unsubscribe[] = [];
  private preAuthUnsubscribers: Unsubscribe[] = [];
  private isProcessingRemoteSnapshot: boolean = false;
  private isSyncPaused: boolean = false;
  private productsSyncTimeout: any = null;
  private locationsSyncTimeout: any = null;
  private branchInventorySyncTimeout: any = null;
  private stockTransfersSyncTimeout: any = null;
  private salesSyncTimeout: any = null;
  private purchasesSyncTimeout: any = null;
  private staffUsersSyncTimeout: any = null;
  private adjustmentsSyncTimeout: any = null;
  private isFlushingLogs: boolean = false;
  private salesUnsub: Unsubscribe | null = null;
  private salesListenerMode: 'archived_false' | 'date_window' | null = null;
  private activeRealtimeSessionKey: string | null = null;
  private isBackfillingSalesArchived: boolean = false;
  private hasHydrated: boolean = false;
  private hydrationListeners: Set<(isHydrated: boolean) => void> = new Set();
  private initialCollectionsPending = new Set(['settings', 'staffUsers', 'products']);
  private status: FirestoreSyncStatus = {
    isConnected: false,
    isSyncing: false,
    lastSyncedAt: null,
    error: null,
  };

  public isInitialHydrationComplete(): boolean {
    return this.hasHydrated;
  }

  public onHydrationComplete(cb: (isHydrated: boolean) => void): () => void {
    this.hydrationListeners.add(cb);
    if (this.hasHydrated) {
      setTimeout(() => cb(true), 0);
    }
    return () => {
      this.hydrationListeners.delete(cb);
    };
  }

  public markCollectionHydrated(col: string) {
    this.initialCollectionsPending.delete(col);
    if (this.initialCollectionsPending.size === 0 && !this.hasHydrated) {
      this.hasHydrated = true;
      this.hydrationListeners.forEach(fn => {
        try { fn(true); } catch {}
      });
    }
  }

  public static getInstance(): FirestoreSyncService {
    if (!this.instance) {
      this.instance = new FirestoreSyncService();
    }
    return this.instance;
  }

  constructor() {
    if (typeof window !== 'undefined') {
      this.registerStorageHooks();

      // Listen for network connectivity changes (Offline Queueing & Sync)
      window.addEventListener('online', () => {
        console.log('[FirestoreSync] Network connection restored. Flushing queued pending_audit_logs to Firestore...');
        this.updateStatus({ isConnected: true, error: null });
        this.flushPendingAuditLogs();
      });

      window.addEventListener('offline', () => {
        console.warn('[FirestoreSync] Network connection lost. Storing activity logs in pending_audit_logs queue.');
        this.updateStatus({ isConnected: false });
      });

      FirebaseAuthService.onAuthChanged((user) => {
        const isAuth = Boolean(user) || FirebaseAuthService.hasFirebaseSession();
        if (isAuth) {
          this.stopPreAuthSync();
          this.updateStatus({ isConnected: true, error: null });
          this.startRealtimeSync();
          // Flush any offline queued activity logs once authenticated
          this.flushPendingAuditLogs();
        } else {
          this.stopRealtimeSync();
          this.updateStatus({ isConnected: false });
          this.markCollectionHydrated('settings');
          this.markCollectionHydrated('products');
          this.markCollectionHydrated('staffUsers');
        }
      });
    }
  }

  /**
   * Connects high-priority local storage hooks directly into Firestore push operations
   */
  private registerStorageHooks() {
    StorageService.setSyncHandler({
      onSaleUpsert: (sale) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncSale(sale);
        }
      },
      onSalesBatch: (sales) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          if (this.salesSyncTimeout) clearTimeout(this.salesSyncTimeout);
          this.salesSyncTimeout = setTimeout(() => {
            this.syncSales(sales);
          }, 1500);
        }
      },
      onSaleDelete: (id) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.deleteSale(id);
        }
      },
      onSalesDelete: (ids) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.deleteSales(ids);
        }
      },
      onPurchaseUpsert: (purchase) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncPurchase(purchase);
        }
      },
      onPurchasesBatch: (purchases) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          if (this.purchasesSyncTimeout) clearTimeout(this.purchasesSyncTimeout);
          this.purchasesSyncTimeout = setTimeout(() => {
            this.syncPurchases(purchases);
          }, 1500);
        }
      },
      onPurchaseDelete: (id) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.deletePurchase(id);
        }
      },
      onCustomerUpsert: (customer) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncCustomer(customer);
        }
      },
      onCustomerDelete: (id) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.deleteCustomer(id);
        }
      },
      onExpenseUpsert: (expense) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncExpense(expense);
        }
      },
      onExpenseDelete: (id) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.deleteExpense(id);
        }
      },
      onProductUpsert: (product) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncProduct(product);
        }
      },
      onProductPriceUpdate: (productId, sellingPrice, costPrice) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncProductPrice(productId, sellingPrice, costPrice);
        }
      },
      onProductsBatch: (products) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          if (this.productsSyncTimeout) clearTimeout(this.productsSyncTimeout);
          this.productsSyncTimeout = setTimeout(() => {
            this.syncProducts(products);
          }, 1200);
        }
      },
      onProductDelete: (id) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.deleteProduct(id);
        }
      },
      onSettingsUpsert: (settings) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncSettings(settings);
        }
      },
      onSupplierUpsert: (supplier) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncSupplier(supplier);
        }
      },
      onSupplierDelete: (id) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.deleteSupplier(id);
        }
      },
      onStaffUserUpsert: (staff) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncStaffUser(staff);
        }
      },
      onStaffUsersBatch: (staffList) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          if (this.staffUsersSyncTimeout) clearTimeout(this.staffUsersSyncTimeout);
          this.staffUsersSyncTimeout = setTimeout(() => {
            this.syncStaffUsers(staffList);
          }, 1500);
        }
      },
      onStaffUserDelete: (id) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.deleteStaffUser(id);
        }
      },
      onLocationsBatch: (locations) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          if (this.locationsSyncTimeout) clearTimeout(this.locationsSyncTimeout);
          this.locationsSyncTimeout = setTimeout(() => {
            this.syncLocations(locations);
          }, 1500);
        }
      },
      onLocationDelete: (id) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.deleteLocation(id);
        }
      },
      onBranchInventoryBatch: (inventory) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          if (this.branchInventorySyncTimeout) clearTimeout(this.branchInventorySyncTimeout);
          this.branchInventorySyncTimeout = setTimeout(() => {
            this.syncBranchInventoryList(inventory);
          }, 1500);
        }
      },
      onStockTransfersBatch: (transfers) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          if (this.stockTransfersSyncTimeout) clearTimeout(this.stockTransfersSyncTimeout);
          this.stockTransfersSyncTimeout = setTimeout(() => {
            this.syncStockTransfers(transfers);
          }, 1500);
        }
      },
      onStockAdjustmentUpsert: (adjustment) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncStockAdjustment(adjustment);
        }
      },
      onStockAdjustmentsBatch: (adjustments) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          if (this.adjustmentsSyncTimeout) clearTimeout(this.adjustmentsSyncTimeout);
          this.adjustmentsSyncTimeout = setTimeout(() => {
            this.syncStockAdjustments(adjustments);
          }, 1200);
        }
      },
      onStockAuditUpsert: (audit) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncStockAudit(audit);
        }
      },
      onStockAuditDelete: (id) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.deleteStockAudit(id);
        }
      },
      onStockAuditReconcile: (params) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncReconcileStockAudit(params);
        }
      },
      onMonthlyCapitalSnapshotUpsert: (snapshot) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncMonthlyCapitalSnapshot(snapshot);
        }
      },
      onCashTransfersBatch: (transfers) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncCashTransfers(transfers);
        }
      },
      onFocDistributionUpsert: (record) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncFocDistribution(record);
        }
      },
      onFocDistributionDelete: (id) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.deleteFocDistribution(id);
        }
      },
      onStockTransferDeviceSync: (params) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncStockTransferDeviceUnits(params);
        }
      },
      onAuditLogUpsert: (entry) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.pushActivityLog(entry);
        }
      },
      onCashDrawerShiftClosed: (shift) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncClosedCashDrawerShift(shift);
        }
      },
      onCashDrawerShiftOpened: (shift) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncOpenedCashDrawerShift(shift);
        }
      },
      onCashDrawerEntryAdded: (params) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncCashDrawerEntry(params);
        }
      },
      onCreditRepaymentRecorded: (params) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncCreditRepayment(params);
        }
      },
      onCreditSaleStatusUpdated: (params) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncCreditSaleStatus(params);
        }
      },
      onSocialMarketingStateUpsert: (state) => {
        if (!this.isSyncPaused && !this.isProcessingRemoteSnapshot && FirebaseAuthService.isAuthenticated()) {
          this.syncSocialMarketingState(state);
        }
      },
    });
  }

  public subscribeStatus(callback: (status: FirestoreSyncStatus) => void): () => void {
    this.statusListeners.add(callback);
    callback(this.status);
    return () => {
      this.statusListeners.delete(callback);
    };
  }

  private updateStatus(partial: Partial<FirestoreSyncStatus>) {
    this.status = { ...this.status, ...partial };
    this.statusListeners.forEach(cb => {
      try {
        cb(this.status);
      } catch (e) {
        console.error('[FirestoreSync] Callback error:', e);
      }
    });
  }

  // ==========================================
  // REAL-TIME FIRESTORE LISTENERS (PULL/SYNC)
  // ==========================================

  /**
   * Safely merges remote settings with local settings.
   * Crucial guarantee: Never allows an empty or missing remote logoUrl, invoiceLogoUrl,
   * or faviconUrl to overwrite a valid existing local branding logo.
   */
  private mergeSettingsSafely(current: ShopSettings, remoteSettings: ShopSettings): ShopSettings {
    const safeCurrent = stripSensitiveSecretsFromSettings(current);
    const safeRemote = stripSensitiveSecretsFromSettings(remoteSettings);

    const hasValidRemoteLogo = Boolean(safeRemote.logoUrl && safeRemote.logoUrl.trim() !== '');
    const hasValidRemoteFavicon = Boolean(safeRemote.faviconUrl && safeRemote.faviconUrl.trim() !== '');
    const hasValidRemoteInvoiceLogo = Boolean(safeRemote.invoiceLogoUrl && safeRemote.invoiceLogoUrl.trim() !== '');

    const resolvedLogoUrl = hasValidRemoteLogo ? safeRemote.logoUrl : (safeCurrent.logoUrl || '');
    const resolvedFaviconUrl = hasValidRemoteFavicon ? safeRemote.faviconUrl : (safeCurrent.faviconUrl || '');
    const resolvedInvoiceLogoUrl = hasValidRemoteInvoiceLogo ? safeRemote.invoiceLogoUrl : (safeCurrent.invoiceLogoUrl || '');

    const invoiceCustomization = safeCurrent.invoiceCustomization ? {
      ...safeCurrent.invoiceCustomization,
      ...(safeRemote.invoiceCustomization || {}),
      shopLogoUrl: safeRemote.invoiceCustomization?.shopLogoUrl || resolvedInvoiceLogoUrl || safeCurrent.invoiceCustomization?.shopLogoUrl || '',
      showShopLogo: safeRemote.invoiceCustomization?.showShopLogo ?? safeCurrent.invoiceCustomization?.showShopLogo ?? true,
    } : safeRemote.invoiceCustomization;

    return stripSensitiveSecretsFromSettings({
      ...safeCurrent,
      ...safeRemote,
      // Preserve local terminal session identity so remote changes do not clobber this terminal's active user
      currentStaffId: safeCurrent.currentStaffId,
      currentStaffName: safeCurrent.currentStaffName,
      currentStaffRole: safeCurrent.currentStaffRole,
      logoUrl: resolvedLogoUrl,
      faviconUrl: resolvedFaviconUrl,
      invoiceLogoUrl: resolvedInvoiceLogoUrl,
      invoiceCustomization: invoiceCustomization as any,
      shopLogoSize: safeRemote.shopLogoSize || safeCurrent.shopLogoSize || 40,
      invoiceLogoSize: safeRemote.invoiceLogoSize || safeCurrent.invoiceLogoSize || 44,
      logoTransparentBg: safeRemote.logoTransparentBg !== undefined 
        ? safeRemote.logoTransparentBg 
        : (safeCurrent.logoTransparentBg ?? true),
    });
  }

  /**
   * Listens to public POS terminal collections (staffUsers and settings/global) before authentication
   * so that the login screen always has the real store branding and staff accounts from Firestore.
   */
  public startPreAuthSync() {
    this.stopPreAuthSync();
    if (!FirebaseAuthService.hasFirebaseSession()) {
      return;
    }
    try {
      // 1. Pre-auth Staff Users Listener
      const unsubStaff = onSnapshot(query(collection(db, 'staffUsers'), limit(500)), (snap) => {
        if (!snap.empty) {
          const remoteStaff: StaffUser[] = [];
          snap.forEach(d => {
            const data = d.data() as StaffUser;
            if (data && !isMockStaffUser(data)) {
              remoteStaff.push({
                ...data,
                id: data.id || d.id,
                active: data.active !== false,
                pin: '',
                password: undefined,
                credentialHash: data.credentialHash,
                credentialSalt: data.credentialSalt,
                credentialIterations: data.credentialIterations,
              });
            }
          });
          if (remoteStaff.length > 0) {
            this.isProcessingRemoteSnapshot = true;
            try {
              const localStaff = StorageService.getStaffUsers();
              const merged = [...localStaff];
              remoteStaff.forEach(remote => {
                const idx = merged.findIndex(l => l.id === remote.id);
                if (idx >= 0) merged[idx] = { ...merged[idx], ...remote };
                else merged.push(remote);
              });
              const cleanMerged = merged.filter(u => !isMockStaffUser(u));
              StorageService.saveStaffUsers(cleanMerged, false);
              this.updateStatus({ lastSyncedAt: new Date(), error: null });
            } finally {
              this.isProcessingRemoteSnapshot = false;
            }
          }
        }
      }, (err) => console.warn('[FirestoreSync] Pre-auth staff listener notice:', err.message));
      this.preAuthUnsubscribers.push(unsubStaff);

      // 2. Pre-auth Settings Listener
      const unsubSettings = onSnapshot(doc(db, 'settings', 'global'), (snap) => {
        if (snap.exists()) {
          const remoteSettings = snap.data() as ShopSettings;
          if (remoteSettings && remoteSettings.shopName) {
            this.isProcessingRemoteSnapshot = true;
            try {
              const current = StorageService.getSettings();
              const merged = this.mergeSettingsSafely(current, remoteSettings);
              StorageService.saveSettings(merged, false);
              this.updateStatus({ lastSyncedAt: new Date(), error: null });
            } finally {
              this.isProcessingRemoteSnapshot = false;
            }
          }
        }
      }, (err) => console.warn('[FirestoreSync] Pre-auth settings listener notice:', err.message));
      this.preAuthUnsubscribers.push(unsubSettings);
    } catch (err) {
      console.warn('[FirestoreSync] startPreAuthSync notice:', err);
    }
  }

  public stopPreAuthSync() {
    this.preAuthUnsubscribers.forEach(unsub => {
      try { unsub(); } catch {}
    });
    this.preAuthUnsubscribers = [];
  }

  /**
   * Starts real-time snapshots for active collections in Firestore.
   * Deduplicates repeated startup calls (e.g. from App mount + Auth observer + Login)
   * and always tears down pre-auth listeners first so staffUsers & settings/global are never subscribed twice.
   */
  public startRealtimeSync(force = false) {
    this.stopPreAuthSync();

    if (this.isSyncPaused) {
      this.stopRealtimeSync();
      console.log('[FirestoreSync] Realtime sync is currently paused. Skipping startRealtimeSync.');
      return;
    }

    if (!FirebaseAuthService.hasFirebaseSession()) {
      this.stopRealtimeSync();
      this.markCollectionHydrated('settings');
      this.markCollectionHydrated('products');
      this.markCollectionHydrated('staffUsers');
      return;
    }

    const fbUser = FirebaseAuthService.getFirebaseUser();
    const isMgrOrOwner = this.isCurrentUserManagerOrOwner();
    const nextSessionKey = `${fbUser?.uid || 'session'}:${isMgrOrOwner ? 'mgr' : 'staff'}`;
    if (!force && this.activeRealtimeSessionKey === nextSessionKey && this.unsubscribers.length > 0) {
      return;
    }

    this.stopRealtimeSync();
    this.activeRealtimeSessionKey = nextSessionKey;

    try {
      // Offline fallback timer: ensure UI unblocks after 2.5s even if network is offline
      setTimeout(() => {
        this.markCollectionHydrated('settings');
        this.markCollectionHydrated('products');
        this.markCollectionHydrated('staffUsers');
      }, 2500);

      // Purge any residual mock data and migrate any legacy plaintext staff PINs/passwords to PBKDF2 + deleteField() (R3)
      this.purgeAllRemoteMockData().catch(() => {});
      this.migrateStaffPlaintextCredentials().catch(() => {});
      this.replayPendingSales().catch(() => {});
      this.replayPendingOfflineRefunds().catch(() => {});

      // 1. Settings Listener
      const unsubSettings = onSnapshot(doc(db, 'settings', 'global'), (snap) => {
        if (snap.exists()) {
          const remoteSettings = snap.data() as ShopSettings;
          if (remoteSettings && remoteSettings.shopName) {
            this.isProcessingRemoteSnapshot = true;
            try {
              const current = StorageService.getSettings();
              const merged = this.mergeSettingsSafely(current, remoteSettings);
              StorageService.saveSettings(merged, false);

              // Auto-repair remote Firestore document if it had empty logos but local had valid ones
              const remoteMissingLogos = (!remoteSettings.logoUrl && merged.logoUrl) ||
                                         (!remoteSettings.faviconUrl && merged.faviconUrl) ||
                                         (!remoteSettings.invoiceLogoUrl && merged.invoiceLogoUrl);
              if (remoteMissingLogos) {
                console.log('[FirestoreSync] Auto-repairing Firestore settings/global with local branding...');
                this.syncSettings(merged);
              }

              if (hasLegacySecretsInSettings(remoteSettings) && this.isCurrentUserOwner()) {
                this.migrateLegacySecretsToOwnerVault(remoteSettings).catch(() => {});
              }

              if (remoteSettings.salesArchivedBackfilled === true) {
                this.attachSalesListener('archived_false');
              } else {
                const currentFbUser = FirebaseAuthService.getFirebaseUser();
                const isBootstrapOwner =
                  (currentFbUser?.email || '').toLowerCase() === 'phonemyatpaing950@gmail.com' &&
                  currentFbUser?.emailVerified === true;
                const activeRole = StorageService.getSettings().currentStaffRole;
                if (isBootstrapOwner || activeRole === 'Owner' || activeRole === 'Manager') {
                  this.backfillLegacySalesArchivedFlag().catch(() => {});
                }
              }

              this.updateStatus({ lastSyncedAt: new Date(), error: null });
            } finally {
              this.isProcessingRemoteSnapshot = false;
              this.markCollectionHydrated('settings');
            }
          } else {
            if ((snap.data() as any)?.salesArchivedBackfilled === true) {
              this.attachSalesListener('archived_false');
            }
            this.markCollectionHydrated('settings');
          }
        } else {
          this.markCollectionHydrated('settings');
        }
      }, (err) => {
        console.warn('[FirestoreSync] Settings listener:', err.message);
        this.markCollectionHydrated('settings');
      });
      this.unsubscribers.push(unsubSettings);

      // 2. Products Listener - handles 'removed' changes, expunges locally deleted tombstones, and preserves recent local sales
      const unsubProducts = onSnapshot(collection(db, 'products'), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const deletedProductIds = new Set(StorageService.getDeletedProductIds());
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as Product | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          if (snap.empty) {
            const currentLocal = StorageService.getProducts();
            if (currentLocal.length > 0 && !StorageService.isFreshDatabase()) {
              this.syncProducts(currentLocal).catch(() => {});
            } else {
              StorageService.saveProducts([], false);
            }
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
            return;
          }

          const remoteProducts: Product[] = [];
          snap.forEach(d => {
            const data = d.data() as Product;
            const prodId = data?.id || d.id;
            if (data && isMockProduct(data)) {
              deleteDoc(doc(db, 'products', d.id)).catch(() => {});
            } else if ((data as any)?.archived === true) {
              // Archived products remain in Firestore for historical invoice/PO integrity but are excluded from active catalog
            } else if (deletedProductIds.has(prodId) || deletedProductIds.has(d.id)) {
              // Soft-archive deleted product in Firestore if not already archived
              setDoc(doc(db, 'products', d.id), { archived: true, deletedAt: new Date().toISOString() }, { merge: true }).catch(() => {});
            } else if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              remoteProducts.push({
                ...data,
                id: prodId,
              });
            }
          });

          // Cloud snapshot is authoritative for inventory and catalog
          StorageService.saveProducts(remoteProducts, false);
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
        } catch (err: any) {
          console.warn('[FirestoreSync] Products listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
          this.markCollectionHydrated('products');
        }
      }, (err) => {
        console.warn('[FirestoreSync] Products listener:', err.message);
        this.markCollectionHydrated('products');
      });
      this.unsubscribers.push(unsubProducts);

      // 3. Sales Listener - query-scoped in Firestore (where archived == false, or 365-day window until one-time legacy backfill completes)
      const cachedSettings = StorageService.getSettings();
      this.attachSalesListener(
        cachedSettings.salesArchivedBackfilled === true || StorageService.isFreshDatabase()
          ? 'archived_false'
          : 'date_window'
      );

      // 3b. Offline Sale Conflicts Listener - keeps Manager Review Queue synchronized across terminals
      const unsubOfflineConflicts = onSnapshot(collection(db, 'offlineSaleConflicts'), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const remoteConflicts: Sale[] = [];
          snap.forEach(d => {
            const data = d.data() as Sale;
            if (data && (data as any).status !== 'voided') {
              remoteConflicts.push({
                ...data,
                id: data.id || d.id,
                syncState: 'conflict',
              });
            }
          });
          StorageService.saveOfflineSaleConflicts(remoteConflicts);
        } catch (err: any) {
          console.warn('[FirestoreSync] OfflineSaleConflicts listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] OfflineSaleConflicts listener:', err.message));
      this.unsubscribers.push(unsubOfflineConflicts);

      // 4. Credit Sales Listener - strictly replaces local state and handles 'removed' changes
      const unsubCreditSales = onSnapshot(collection(db, 'creditSales'), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as CreditSaleRecord | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          if (snap.empty) {
            const currentLocal = StorageService.getCreditSales();
            if (currentLocal.length === 0 || StorageService.isFreshDatabase()) {
              StorageService.saveCreditSales([], false);
            }
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
            return;
          }

          const remoteCreditSales: CreditSaleRecord[] = [];
          snap.forEach(d => {
            const data = d.data() as CreditSaleRecord;
            if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              remoteCreditSales.push({ ...data, id: data.id || d.id });
            }
          });

          StorageService.saveCreditSales(remoteCreditSales, false);
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
        } catch (err: any) {
          console.warn('[FirestoreSync] Credit sales listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Credit sales listener:', err.message));
      this.unsubscribers.push(unsubCreditSales);

      // 5. Purchases Listener (bounded to latest 1,000 records to prevent unbounded reads)
      const unsubPurchases = onSnapshot(query(collection(db, 'purchases'), orderBy('date', 'desc'), limit(1000)), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as PurchaseRecord | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          if (snap.empty) {
            const currentLocal = StorageService.getPurchases();
            const cleanLocal = currentLocal.filter(p => !isMockPurchase(p));
            if (cleanLocal.length > 0 && !StorageService.isFreshDatabase()) {
              this.syncPurchases(cleanLocal).catch(() => {});
            } else {
              StorageService.savePurchases([], false);
            }
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
            return;
          }

          const remotePurchases: PurchaseRecord[] = [];
          const mockPurchaseDocsToDelete: string[] = [];

          snap.forEach(d => {
            const data = d.data() as PurchaseRecord;
            const poId = data?.id || d.id;
            if (data && (isMockPurchase(data) || isMockPurchase({ id: d.id, ...data }))) {
              mockPurchaseDocsToDelete.push(d.id);
            } else if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              remotePurchases.push({ ...data, id: poId });
            }
          });

          if (mockPurchaseDocsToDelete.length > 0) {
            mockPurchaseDocsToDelete.forEach(id => deleteDoc(doc(db, 'purchases', id)).catch(() => {}));
          }

          StorageService.savePurchases(remotePurchases, false);
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
        } catch (err: any) {
          console.warn('[FirestoreSync] Purchases listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Purchases listener:', err.message));
      this.unsubscribers.push(unsubPurchases);

      // 6. Customers Listener - strictly replaces local state and handles 'removed' changes
      const unsubCustomers = onSnapshot(collection(db, 'customers'), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as Customer | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          if (snap.empty) {
            StorageService.saveCustomers([], false);
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
            return;
          }

          const remoteCustomers: Customer[] = [];
          const mockCustDocsToDelete: string[] = [];

          snap.forEach(d => {
            const data = d.data() as Customer;
            const custId = data?.id || d.id;
            if (data && (isMockCustomer(data) || isMockCustomer({ id: d.id, ...data }))) {
              mockCustDocsToDelete.push(d.id);
            } else if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              remoteCustomers.push({ ...data, id: custId });
            }
          });

          if (mockCustDocsToDelete.length > 0) {
            mockCustDocsToDelete.forEach(id => deleteDoc(doc(db, 'customers', id)).catch(() => {}));
          }

          StorageService.saveCustomers(remoteCustomers, false);
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
        } catch (err: any) {
          console.warn('[FirestoreSync] Customers listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Customers listener:', err.message));
      this.unsubscribers.push(unsubCustomers);

      // 7. Expenses Listener (bounded to latest 1,000 records)
      const unsubExpenses = onSnapshot(query(collection(db, 'expenses'), orderBy('date', 'desc'), limit(1000)), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as ExpenseRecord | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          if (snap.empty) {
            const currentLocal = StorageService.getExpenses();
            const cleanLocal = currentLocal.filter(e => !isMockExpense(e));
            if (cleanLocal.length > 0 && !StorageService.isFreshDatabase()) {
              this.syncExpenses(cleanLocal).catch(() => {});
            } else {
              StorageService.saveExpenses([], false);
            }
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
            return;
          }

          const remoteExpenses: ExpenseRecord[] = [];
          const mockExpenseDocsToDelete: string[] = [];

          snap.forEach(d => {
            const data = d.data() as ExpenseRecord;
            const expId = data?.id || d.id;
            if (data && (isMockExpense(data) || isMockExpense({ id: d.id, ...data }))) {
              mockExpenseDocsToDelete.push(d.id);
            } else if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              remoteExpenses.push({ ...data, id: expId });
            }
          });

          if (mockExpenseDocsToDelete.length > 0) {
            mockExpenseDocsToDelete.forEach(id => deleteDoc(doc(db, 'expenses', id)).catch(() => {}));
          }

          StorageService.saveExpenses(remoteExpenses, false);
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
        } catch (err: any) {
          console.warn('[FirestoreSync] Expenses listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Expenses listener:', err.message));
      this.unsubscribers.push(unsubExpenses);

      // 8. Expense Categories Listener
      const unsubExpenseCategories = onSnapshot(doc(db, 'expenseCategories', 'global'), (snap) => {
        if (snap.exists()) {
          const categories = snap.data()?.categories as ExpenseCategoryItem[];
          if (Array.isArray(categories)) {
            this.isProcessingRemoteSnapshot = true;
            try {
              StorageService.saveExpenseCategories(categories, false);
              this.updateStatus({ lastSyncedAt: new Date(), error: null });
            } finally {
              this.isProcessingRemoteSnapshot = false;
            }
          }
        }
      }, (err) => console.warn('[FirestoreSync] Expense categories listener:', err.message));
      this.unsubscribers.push(unsubExpenseCategories);

      // 9. Suppliers Listener - strictly replaces local state and handles 'removed' changes
      const unsubSuppliers = onSnapshot(collection(db, 'suppliers'), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as Supplier | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          if (snap.empty) {
            StorageService.saveSuppliers([], false);
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
            return;
          }

          const remoteSuppliers: Supplier[] = [];
          const mockSupplierDocsToDelete: string[] = [];

          snap.forEach(d => {
            const data = d.data() as Supplier;
            const supId = data?.id || d.id;
            if (data && (isMockSupplier(data) || isMockSupplier({ id: d.id, ...data }))) {
              mockSupplierDocsToDelete.push(d.id);
            } else if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              remoteSuppliers.push({ ...data, id: supId });
            }
          });

          if (mockSupplierDocsToDelete.length > 0) {
            mockSupplierDocsToDelete.forEach(id => deleteDoc(doc(db, 'suppliers', id)).catch(() => {}));
          }

          StorageService.saveSuppliers(remoteSuppliers, false);
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
        } catch (err: any) {
          console.warn('[FirestoreSync] Suppliers listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Suppliers listener:', err.message));
      this.unsubscribers.push(unsubSuppliers);

      // 10. Staff Users Listener (bounded; pre-auth staffUsers listener is stopped before this attaches)
      const unsubStaff = onSnapshot(query(collection(db, 'staffUsers'), limit(500)), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as StaffUser | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          const localStaffMap = new Map(StorageService.getStaffUsers().map(u => [u.id, u]));
          const remoteStaff: StaffUser[] = [];
          snap.forEach(d => {
            const data = d.data() as StaffUser;
            if (data && !isMockStaffUser(data) && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              const staffId = data.id || d.id;
              const existingLocal = localStaffMap.get(staffId);
              remoteStaff.push({
                ...data,
                id: staffId,
                pin: '',
                password: undefined,
                credentialHash: data.credentialHash || existingLocal?.credentialHash,
                credentialSalt: data.credentialSalt || existingLocal?.credentialSalt,
                credentialIterations: data.credentialIterations || existingLocal?.credentialIterations,
              });
            } else if (data && isMockStaffUser(data)) {
              deleteDoc(d.ref).catch(() => {});
            }
          });

          if (remoteStaff.length > 0) {
            StorageService.saveStaffUsers(remoteStaff, false);
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
          }
        } catch (err: any) {
          console.warn('[FirestoreSync] Staff listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
          this.markCollectionHydrated('staffUsers');
        }
      }, (err) => {
        console.warn('[FirestoreSync] Staff listener:', err.message);
        this.markCollectionHydrated('staffUsers');
      });
      this.unsubscribers.push(unsubStaff);

      // 11. Role Permissions Listener
      const unsubRolePerms = onSnapshot(doc(db, 'rolePermissions', 'global'), (snap) => {
        if (snap.exists()) {
          const perms = snap.data()?.permissions as Record<any, any>;
          if (perms) {
            this.isProcessingRemoteSnapshot = true;
            try {
              StorageService.saveRolePermissions(perms, false);
              this.updateStatus({ lastSyncedAt: new Date(), error: null });
            } finally {
              this.isProcessingRemoteSnapshot = false;
            }
          }
        }
      }, (err) => console.warn('[FirestoreSync] Role permissions listener:', err.message));
      this.unsubscribers.push(unsubRolePerms);

      // 12. Cash Drawer Listener
      const unsubCashDrawer = onSnapshot(doc(db, 'cashDrawer', 'current'), (snap) => {
        if (snap.exists()) {
          const remoteDrawer = snap.data() as CashDrawerRecord;
          if (isMockCashDrawer(remoteDrawer)) {
            const cleanDrawer = StorageService.getCashDrawer();
            setDoc(doc(db, 'cashDrawer', 'current'), cleanDrawer).catch(() => {});
          } else if (remoteDrawer && (remoteDrawer.openingFloat !== undefined || remoteDrawer.status !== undefined)) {
            this.isProcessingRemoteSnapshot = true;
            try {
              StorageService.saveCashDrawer(remoteDrawer, false);
              this.updateStatus({ lastSyncedAt: new Date(), error: null });
            } finally {
              this.isProcessingRemoteSnapshot = false;
            }
          }
        }
      }, (err) => console.warn('[FirestoreSync] Cash drawer listener:', err.message));
      this.unsubscribers.push(unsubCashDrawer);

      // 12b. Cash Drawer Shifts Archive Listener (bounded to latest 120 shifts)
      const unsubCashDrawerShifts = onSnapshot(query(collection(db, 'cashDrawerShifts'), orderBy('openedAt', 'desc'), limit(120)), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const shifts: CashDrawerRecord[] = [];
          snap.forEach(d => {
            const data = d.data() as CashDrawerRecord;
            if (data && (data.status || data.openedAt) && !isMockCashDrawer(data)) {
              shifts.push({ ...data, id: data.id || d.id });
            }
          });
          shifts.sort((a, b) => new Date(b.openedAt || b.date || 0).getTime() - new Date(a.openedAt || a.date || 0).getTime());
          StorageService.saveCashDrawerShifts(shifts, false);
        } catch (err: any) {
          console.warn('[FirestoreSync] Cash drawer shifts listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Cash drawer shifts listener:', err.message));
      this.unsubscribers.push(unsubCashDrawerShifts);

      // 13. Pre-Orders Listener (bounded to latest 500 pre-orders)
      const unsubPreOrders = onSnapshot(query(collection(db, 'preOrders'), orderBy('orderDate', 'desc'), limit(500)), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as PreOrder | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          if (snap.empty) {
            const currentLocal = StorageService.getPreOrders();
            if (currentLocal.length === 0 || StorageService.isFreshDatabase()) {
              StorageService.savePreOrders([], false);
            }
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
            return;
          }

          const remotePreOrders: PreOrder[] = [];
          snap.forEach(d => {
            const data = d.data() as PreOrder;
            if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              remotePreOrders.push({ ...data, id: data.id || d.id });
            }
          });

          StorageService.savePreOrders(remotePreOrders, false);
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
        } catch (err: any) {
          console.warn('[FirestoreSync] Pre-orders listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Pre-orders listener:', err.message));
      this.unsubscribers.push(unsubPreOrders);

      // 14. Stock Adjustments Listener (bounded to latest 500 adjustments)
      const unsubAdjustments = onSnapshot(query(collection(db, 'stockAdjustments'), orderBy('timestamp', 'desc'), limit(500)), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as StockAdjustment | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          if (snap.empty) {
            const currentLocal = StorageService.getStockAdjustments();
            if (currentLocal.length > 0) {
              this.syncStockAdjustments(currentLocal).catch(() => {});
            } else {
              StorageService.saveStockAdjustments([], false);
            }
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
            return;
          }

          const remoteAdjs: StockAdjustment[] = [];
          snap.forEach(d => {
            const data = d.data() as StockAdjustment;
            if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              remoteAdjs.push({ ...data, id: data.id || d.id });
            }
          });

          // Smart merge: preserve any local adjustments that haven't pushed yet
          const currentLocal = StorageService.getStockAdjustments();
          const mergedMap = new Map<string, StockAdjustment>();
          remoteAdjs.forEach(adj => mergedMap.set(adj.id, adj));
          currentLocal.forEach(adj => {
            if (!removedIds.has(adj.id) && !mergedMap.has(adj.id)) {
              mergedMap.set(adj.id, adj);
              this.syncStockAdjustment(adj).catch(() => {});
            }
          });

          const finalAdjs = Array.from(mergedMap.values()).sort((a, b) => {
            const timeA = new Date(a.timestamp || (a as any).createdAt || 0).getTime();
            const timeB = new Date(b.timestamp || (b as any).createdAt || 0).getTime();
            return timeB - timeA;
          });

          StorageService.saveStockAdjustments(finalAdjs, false);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('mobileshop_data_updated', {
              detail: { key: 'STOCK_ADJUSTMENTS', timestamp: Date.now() }
            }));
          }
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
        } catch (err: any) {
          console.warn('[FirestoreSync] Stock adjustments listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Stock adjustments listener:', err.message));
      this.unsubscribers.push(unsubAdjustments);

      // 15. Price Changes Listener (bounded to latest 500 changes)
      const unsubPriceChanges = onSnapshot(query(collection(db, 'priceChanges'), orderBy('timestamp', 'desc'), limit(500)), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as PriceChangeRecord | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          if (snap.empty) {
            StorageService.savePriceChanges([], false);
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
            return;
          }

          const remotePcs: PriceChangeRecord[] = [];
          snap.forEach(d => {
            const data = d.data() as PriceChangeRecord;
            if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              remotePcs.push({ ...data, id: data.id || d.id });
            }
          });

          StorageService.savePriceChanges(remotePcs, false);
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
        } catch (err: any) {
          console.warn('[FirestoreSync] Price changes listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Price changes listener:', err.message));
      this.unsubscribers.push(unsubPriceChanges);

      // 16. Stock Audits Listener (bounded to latest 100 audit sessions)
      const unsubAudits = onSnapshot(query(collection(db, 'stockAudits'), orderBy('createdAt', 'desc'), limit(100)), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as StockAuditSession | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          if (snap.empty) {
            StorageService.saveStockAudits([], false);
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
            return;
          }

          const remoteAudits: StockAuditSession[] = [];
          snap.forEach(d => {
            const data = d.data() as StockAuditSession;
            if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              remoteAudits.push({ ...data, id: data.id || d.id });
            }
          });

          StorageService.saveStockAudits(remoteAudits, false);
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
        } catch (err: any) {
          console.warn('[FirestoreSync] Stock audits listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Stock audits listener:', err.message));
      this.unsubscribers.push(unsubAudits);

      // 17. Damage Logs Listener (bounded to latest 500 damage logs)
      const unsubDamage = onSnapshot(query(collection(db, 'damageLogs'), orderBy('reportedAt', 'desc'), limit(500)), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as DamageLog | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          if (snap.empty) {
            StorageService.saveDamageLogs([], false);
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
            return;
          }

          const remoteDamage: DamageLog[] = [];
          snap.forEach(d => {
            const data = d.data() as DamageLog;
            if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              remoteDamage.push({ ...data, id: data.id || d.id });
            }
          });

          StorageService.saveDamageLogs(remoteDamage, false);
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
        } catch (err: any) {
          console.warn('[FirestoreSync] Damage logs listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Damage logs listener:', err.message));
      this.unsubscribers.push(unsubDamage);

      // 18. Announcements Listener (bounded to latest 100 announcements)
      const unsubAnnounce = onSnapshot(query(collection(db, 'announcements'), orderBy('createdAt', 'desc'), limit(100)), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as Announcement | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          if (snap.empty) {
            StorageService.saveAnnouncements([], false);
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
            return;
          }

          const remoteAnnounce: Announcement[] = [];
          const mockAnnounceToDelete: string[] = [];

          snap.forEach(d => {
            const data = d.data() as Announcement;
            if (data && (isMockAnnouncement(data) || isMockAnnouncement({ id: d.id, ...data }))) {
              mockAnnounceToDelete.push(d.id);
            } else if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              remoteAnnounce.push({ ...data, id: data.id || d.id });
            }
          });

          if (mockAnnounceToDelete.length > 0) {
            mockAnnounceToDelete.forEach(id => deleteDoc(doc(db, 'announcements', id)).catch(() => {}));
          }

          StorageService.saveAnnouncements(remoteAnnounce, false);
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
        } catch (err: any) {
          console.warn('[FirestoreSync] Announcements listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Announcements listener:', err.message));
      this.unsubscribers.push(unsubAnnounce);

      // 19. Chat Messages Listener (bounded to latest 300 messages, re-sorted chronologically for chat display)
      const unsubChat = onSnapshot(query(collection(db, 'chatMessages'), orderBy('timestamp', 'desc'), limit(300)), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as ChatMessage | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          if (snap.empty) {
            StorageService.saveChatMessages([], false);
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
            return;
          }

          const remoteChat: ChatMessage[] = [];
          snap.forEach(d => {
            const data = d.data() as ChatMessage;
            if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              remoteChat.push({ ...data, id: data.id || d.id });
            }
          });
          remoteChat.sort((a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime());

          StorageService.saveChatMessages(remoteChat, false);
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
        } catch (err: any) {
          console.warn('[FirestoreSync] Chat messages listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Chat messages listener:', err.message));
      this.unsubscribers.push(unsubChat);

      // 20. Audit Logs Listener (bounded to latest 500 audit events)
      const unsubAudit = onSnapshot(query(collection(db, 'auditLogs'), orderBy('timestamp', 'desc'), limit(500)), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
              const data = change.doc.data() as AuditLogEntry | undefined;
              if (data?.id) removedIds.add(data.id);
            }
          });

          if (snap.empty) {
            const pendingQueue = this.getPendingAuditLogs();
            if (pendingQueue.length > 0) {
              StorageService.saveAuditLogs(pendingQueue, false);
            } else {
              StorageService.saveAuditLogs([], false);
            }
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
            return;
          }

          const remoteLogs: AuditLogEntry[] = [];
          const mockAuditLogsToDelete: string[] = [];

          snap.forEach(d => {
            const rawData = d.data();
            const data = rawData ? normalizeAuditLogFromFirestore(rawData, d.id) : undefined;
            if (data && (isMockAuditLog(data) || isMockAuditLog({ id: d.id, ...data }))) {
              mockAuditLogsToDelete.push(d.id);
            } else if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
              remoteLogs.push(data);
            }
          });

          // Merge any unsynced local pending_audit_logs so offline logs are never wiped by remote snapshots
          const pendingLocalLogs = this.getPendingAuditLogs();
          const mergedMap = new Map<string, AuditLogEntry>();
          remoteLogs.forEach(l => {
            if (l?.id) mergedMap.set(l.id, l);
          });
          pendingLocalLogs.forEach(l => {
            if (l?.id && !mergedMap.has(l.id) && !removedIds.has(l.id)) {
              mergedMap.set(l.id, l);
            }
          });
          const mergedLogs = Array.from(mergedMap.values()).sort(
            (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
          );

          StorageService.saveAuditLogs(mergedLogs, false);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('mobileshop_data_updated', {
              detail: { key: 'AUDIT_LOGS', timestamp: Date.now() }
            }));
          }
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
        } catch (err: any) {
          console.warn('[FirestoreSync] Audit logs listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Audit logs listener:', err.message));
      this.unsubscribers.push(unsubAudit);

      // 21. Locations & Warehouses Listener
      const unsubLocations = onSnapshot(collection(db, 'locations'), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          const deletedLocIds = new Set(StorageService.getDeletedLocationIds());
          const removedIds = new Set<string>();
          snap.docChanges().forEach(change => {
            if (change.type === 'removed') {
              removedIds.add(change.doc.id);
            }
          });

          if (!snap.empty) {
            const remoteLocs: StoreLocation[] = [];
            snap.forEach(d => {
              const data = d.data() as StoreLocation;
              const locId = data?.id || d.id;
              if (deletedLocIds.has(locId) || deletedLocIds.has(d.id)) {
                // Expunge ghost location from Firestore if it was deleted locally
                deleteDoc(doc(db, 'locations', d.id)).catch(() => {});
              } else if (data && !removedIds.has(d.id) && !removedIds.has(locId)) {
                remoteLocs.push({ ...data, id: locId });
              }
            });
            if (remoteLocs.length > 0) {
              StorageService.saveLocations(remoteLocs, false);
            }
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
          }
        } catch (err: any) {
          console.warn('[FirestoreSync] Locations listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Locations listener warning:', err.message));
      this.unsubscribers.push(unsubLocations);

      // 22. Branch Inventory Localized Stock Ledger Listener
      const unsubBranchInv = onSnapshot(collection(db, 'branch_inventory'), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          if (!snap.empty) {
            const remoteInv: BranchInventory[] = [];
            snap.forEach(d => {
              const data = d.data() as BranchInventory;
              if (data) remoteInv.push({ ...data, id: data.id || d.id });
            });
            StorageService.saveBranchInventoryList(remoteInv, false);
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
          }
        } catch (err: any) {
          console.warn('[FirestoreSync] Branch inventory listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Branch inventory listener warning:', err.message));
      this.unsubscribers.push(unsubBranchInv);

      // 23. Inter-Branch Stock Transfers Listener (bounded to latest 300 transfers)
      const unsubTransfers = onSnapshot(query(collection(db, 'stock_transfers'), orderBy('createdAt', 'desc'), limit(300)), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          if (!snap.empty) {
            const remoteTransfers: StockTransfer[] = [];
            snap.forEach(d => {
              const data = d.data() as StockTransfer;
              if (data && (isMockStockTransfer(data) || isMockStockTransfer({ id: d.id, ...data }))) {
                deleteDoc(d.ref).catch(() => {});
              } else if (data) {
                remoteTransfers.push({ ...data, id: data.id || d.id });
              }
            });
            StorageService.saveStockTransfers(remoteTransfers, false);
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
          } else {
            StorageService.saveStockTransfers([], false);
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
          }
        } catch (err: any) {
          console.warn('[FirestoreSync] Stock transfers listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] Stock transfers listener warning:', err.message));
      this.unsubscribers.push(unsubTransfers);

      // 24-27 (Manager/Owner-only collections): Avoid attaching dead/unauthorized listeners on Cashier & Inventory terminals
      if (isMgrOrOwner) {
        // 24. Monthly Capital Snapshots Listener (H12)
        const unsubCapitalSnapshots = onSnapshot(collection(db, 'monthlyCapitalSnapshots'), (snap) => {
          this.isProcessingRemoteSnapshot = true;
          try {
            if (!snap.empty) {
              const remoteMap: Record<string, MonthlyCapitalSnapshot> = {};
              snap.forEach(d => {
                const data = d.data() as MonthlyCapitalSnapshot;
                if (data) {
                  const key = data.monthYM || d.id;
                  remoteMap[key] = { ...data, monthYM: key };
                }
              });
              StorageService.saveMonthlyCapitalSnapshots(remoteMap, false);
              this.updateStatus({ lastSyncedAt: new Date(), error: null });
            }
          } catch (err: any) {
            console.warn('[FirestoreSync] Monthly capital snapshots listener error:', err?.message || err);
          } finally {
            this.isProcessingRemoteSnapshot = false;
          }
        }, (err) => console.warn('[FirestoreSync] Monthly capital snapshots listener warning:', err.message));
        this.unsubscribers.push(unsubCapitalSnapshots);

        // 25. Capital Cash Transfers Listener (bounded to latest 300 transfers)
        const unsubCashTransfers = onSnapshot(query(collection(db, 'capitalCashTransfers'), orderBy('timestamp', 'desc'), limit(300)), (snap) => {
          this.isProcessingRemoteSnapshot = true;
          try {
            if (!snap.empty) {
              const remoteList: CapitalCashTransfer[] = [];
              snap.forEach(d => {
                const data = d.data() as CapitalCashTransfer;
                if (data) remoteList.push({ ...data, id: data.id || d.id });
              });
              remoteList.sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime());
              StorageService.saveCashTransfers(remoteList, false);
              this.updateStatus({ lastSyncedAt: new Date(), error: null });
            } else {
              StorageService.saveCashTransfers([], false);
              this.updateStatus({ lastSyncedAt: new Date(), error: null });
            }
          } catch (err: any) {
            console.warn('[FirestoreSync] Capital cash transfers listener error:', err?.message || err);
          } finally {
            this.isProcessingRemoteSnapshot = false;
          }
        }, (err) => console.warn('[FirestoreSync] Capital cash transfers listener warning:', err.message));
        this.unsubscribers.push(unsubCashTransfers);

        // 27. Social Marketing State Listener (H12)
        const unsubSocialState = onSnapshot(doc(db, 'socialMarketing', 'state'), (snap) => {
          if (snap.exists()) {
            this.isProcessingRemoteSnapshot = true;
            try {
              const data = snap.data() as any;
              if (data) {
                StorageService.saveSocialMarketingState(data, false);
                this.updateStatus({ lastSyncedAt: new Date(), error: null });
              }
            } catch (err: any) {
              console.warn('[FirestoreSync] Social marketing state listener error:', err?.message || err);
            } finally {
              this.isProcessingRemoteSnapshot = false;
            }
          }
        }, (err) => console.warn('[FirestoreSync] Social marketing state listener warning:', err.message));
        this.unsubscribers.push(unsubSocialState);
      }

      // 26. FOC Gift Distributions Listener (bounded to latest 500 records)
      const unsubFocDistributions = onSnapshot(query(collection(db, 'focDistributions'), orderBy('date', 'desc'), limit(500)), (snap) => {
        this.isProcessingRemoteSnapshot = true;
        try {
          if (!snap.empty) {
            const remoteFoc: FocDistributionRecord[] = [];
            snap.forEach(d => {
              const data = d.data() as FocDistributionRecord;
              if (data) remoteFoc.push({ ...data, id: data.id || d.id });
            });
            remoteFoc.sort((a, b) => new Date(b.date || (b as any).createdAt || 0).getTime() - new Date(a.date || (a as any).createdAt || 0).getTime());
            StorageService.saveFocDistributions(remoteFoc, false);
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
          } else {
            StorageService.saveFocDistributions([], false);
            this.updateStatus({ lastSyncedAt: new Date(), error: null });
          }
        } catch (err: any) {
          console.warn('[FirestoreSync] FOC distributions listener error:', err?.message || err);
        } finally {
          this.isProcessingRemoteSnapshot = false;
        }
      }, (err) => console.warn('[FirestoreSync] FOC distributions listener warning:', err.message));
      this.unsubscribers.push(unsubFocDistributions);

      this.updateStatus({ isConnected: true, error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Realtime sync initialization warning:', err.message);
      this.updateStatus({ error: err.message });
    }
  }

  public stopRealtimeSync() {
    this.activeRealtimeSessionKey = null;
    if (this.salesUnsub) {
      try {
        this.salesUnsub();
      } catch {
        // ignore
      }
      this.salesUnsub = null;
      this.salesListenerMode = null;
    }
    this.unsubscribers.forEach(unsub => {
      try {
        unsub();
      } catch {
        // ignore
      }
    });
    this.unsubscribers = [];
  }

  /**
   * Subscribes to recent active POS sales using a single-field descending Firestore query with an explicit
   * ceiling (latest 2,000 sales or recent 90-day window during initial legacy backfill) so archived or years-old
   * sales never cause unbounded Firestore read bills or browser storage exhaustion.
   */
  private attachSalesListener(mode: 'archived_false' | 'date_window'): void {
    if (this.isSyncPaused || !FirebaseAuthService.hasFirebaseSession()) return;
    if (this.salesListenerMode === mode && this.salesUnsub) return;

    if (this.salesUnsub) {
      try {
        this.salesUnsub();
      } catch {
        // ignore
      }
      this.salesUnsub = null;
    }

    this.salesListenerMode = mode;
    const salesColRef = collection(db, 'sales');
    const salesQuery = mode === 'archived_false'
      ? query(salesColRef, orderBy('date', 'desc'), limit(2000))
      : query(
          salesColRef,
          where('date', '>=', new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString().slice(0, 10)),
          orderBy('date', 'desc'),
          limit(2000)
        );

    this.salesUnsub = onSnapshot(salesQuery, (snap) => {
      this.isProcessingRemoteSnapshot = true;
      try {
        const removedIds = new Set<string>();
        snap.docChanges().forEach(change => {
          if (change.type === 'removed') {
            removedIds.add(change.doc.id);
            const data = change.doc.data() as Sale | undefined;
            if (data?.id) removedIds.add(data.id);
          }
        });

        if (snap.empty) {
          // Only preserve local offline pending/conflict sales; never re-upload already-synced local sales
          // when cloud has 0 active sales (e.g. after archival purge).
          const localPendingSales = StorageService.getSales().filter(
            ls => ls && ls.id && (ls.syncState === 'pending' || ls.syncState === 'conflict') && !removedIds.has(ls.id)
          );
          StorageService.saveSales(localPendingSales, false);
          if (
            localPendingSales.some(s => s.syncState === 'pending') &&
            typeof navigator !== 'undefined' &&
            navigator.onLine &&
            FirebaseAuthService.isAuthenticated()
          ) {
            this.replayPendingSales().catch(() => {});
          }
          this.updateStatus({ lastSyncedAt: new Date(), error: null });
          return;
        }

        const remoteSales: Sale[] = [];
        const MOCK_IDS = new Set(['sale-1', 'sale-2', 'sale-3', 'sale-4', 'sale-5', 'sale-6']);
        let sawMissingArchivedField = false;

        snap.forEach(d => {
          const data = d.data() as Sale;
          if (data && !removedIds.has(d.id) && !removedIds.has(data.id)) {
            if ((data as any).archived === undefined) {
              sawMissingArchivedField = true;
            }
            const saleId = data.id || d.id;
            const isMock = MOCK_IDS.has(saleId) ||
              MOCK_IDS.has(d.id) ||
              (data.soldBy && data.soldBy.includes('Ko Min Thu') && (saleId.startsWith('sale-') || d.id.startsWith('sale-')));

            if (!isMock && !(data as any).archived && (data as any).status !== 'voided') {
              remoteSales.push({ ...data, id: saleId });
            }
          }
        });

        if (mode === 'date_window' && sawMissingArchivedField) {
          const currentFbUser = FirebaseAuthService.getFirebaseUser();
          const isBootstrapOwner =
            (currentFbUser?.email || '').toLowerCase() === 'phonemyatpaing950@gmail.com' &&
            currentFbUser?.emailVerified === true;
          const activeRole = StorageService.getSettings().currentStaffRole;
          if (isBootstrapOwner || activeRole === 'Owner' || activeRole === 'Manager') {
            this.backfillLegacySalesArchivedFlag().catch(() => {});
          }
        }

        const remoteIdSet = new Set(remoteSales.map(s => s.id));
        const localPendingSales = StorageService.getSales().filter(
          ls => ls && ls.id && (ls.syncState === 'pending' || ls.syncState === 'conflict') && !remoteIdSet.has(ls.id) && !removedIds.has(ls.id)
        );
        if (localPendingSales.length > 0) {
          for (const pendingSale of localPendingSales) {
            remoteSales.push(pendingSale);
          }
          if (
            localPendingSales.some(s => s.syncState === 'pending') &&
            typeof navigator !== 'undefined' &&
            navigator.onLine &&
            FirebaseAuthService.isAuthenticated()
          ) {
            this.replayPendingSales().catch(() => {});
          }
        }

        remoteSales.sort((a, b) => {
          const timeA = new Date(a.date || (a as any).createdAt || 0).getTime();
          const timeB = new Date(b.date || (b as any).createdAt || 0).getTime();
          return timeB - timeA;
        });

        StorageService.saveSales(remoteSales, false);
        this.updateStatus({ lastSyncedAt: new Date(), error: null });
      } catch (err: any) {
        console.warn('[FirestoreSync] Sales listener error:', err?.message || err);
      } finally {
        this.isProcessingRemoteSnapshot = false;
      }
    }, (err) => console.warn('[FirestoreSync] Sales listener:', err.message));
  }

  /**
   * One-time idempotent migration for Managers/Owners: ensures every legacy `sales` doc
   * without an `archived` field gets `archived: false` (or `true` if voided), then marks
   * `settings/global.salesArchivedBackfilled = true` and switches POS listeners to `where('archived', '==', false)`.
   */
  private async backfillLegacySalesArchivedFlag(): Promise<void> {
    if (this.isBackfillingSalesArchived || !FirebaseAuthService.isAuthenticated()) return;
    this.isBackfillingSalesArchived = true;
    try {
      const settingsSnap = await getDoc(doc(db, 'settings', 'global'));
      if (settingsSnap.exists() && settingsSnap.data()?.salesArchivedBackfilled === true) {
        this.attachSalesListener('archived_false');
        return;
      }

      const snap = await getDocs(collection(db, 'sales'));
      const docsNeedingFlag: Array<{ ref: any; archived: boolean }> = [];
      snap.forEach(d => {
        const data = d.data() as any;
        if (data && data.archived === undefined) {
          docsNeedingFlag.push({
            ref: d.ref,
            archived: data.status === 'voided',
          });
        }
      });

      const CHUNK_SIZE = 400;
      for (let i = 0; i < docsNeedingFlag.length; i += CHUNK_SIZE) {
        const chunk = docsNeedingFlag.slice(i, i + CHUNK_SIZE);
        const batch = writeBatch(db);
        chunk.forEach(item => {
          batch.set(item.ref, { archived: item.archived }, { merge: true });
        });
        await batch.commit();
      }

      const nowIso = new Date().toISOString();
      await setDoc(doc(db, 'settings', 'global'), {
        salesArchivedBackfilled: true,
        salesArchivedBackfilledAt: nowIso,
      }, { merge: true });

      const currentSettings = StorageService.getSettings();
      StorageService.saveSettings({
        ...currentSettings,
        salesArchivedBackfilled: true,
        salesArchivedBackfilledAt: nowIso,
      }, false);

      this.attachSalesListener('archived_false');
    } catch (err: any) {
      console.warn('[FirestoreSync] Legacy sales archived-flag backfill notice:', err?.message || err);
    } finally {
      this.isBackfillingSalesArchived = false;
    }
  }

  /**
   * Pauses all realtime listeners and outgoing sync updates.
   * Useful when performing critical database-clearing or wipe operations.
   */
  public pauseSync(): void {
    console.log('[FirestoreSync] Pausing all realtime listeners and outgoing sync...');
    this.isSyncPaused = true;
    this.stopRealtimeSync();
  }

  /**
   * Resumes realtime sync and re-establishes snapshots if authenticated.
   */
  public resumeSync(): void {
    console.log('[FirestoreSync] Resuming realtime sync...');
    this.isSyncPaused = false;
    if (FirebaseAuthService.isAuthenticated()) {
      this.startRealtimeSync();
    }
  }

  public isPaused(): boolean {
    return this.isSyncPaused;
  }

  // ==========================================
  // ATOMIC TRANSACTIONS & MULTI-DEVICE CONCURRENCY
  // ==========================================

  /**
   * Executes an atomic sale checkout.
   * If Firestore is connected, performs an atomic runTransaction with read-before-write validation
   * to guarantee that another terminal hasn't concurrently sold the same IMEI or consumed stock.
   */
  public async executeAtomicSaleTransaction({
    sale,
    creditRecord,
    cartItems,
    updatedCustomer,
    preOrderId,
    isReplay = false,
  }: {
    sale: Sale;
    creditRecord?: CreditSaleRecord;
    cartItems: Array<{
      product: Product;
      quantity: number;
      selectedImei?: string;
      selectedImei2?: string;
    }>;
    updatedCustomer?: Customer;
    preOrderId?: string;
    isReplay?: boolean;
  }): Promise<{
    success: boolean;
    error?: string;
    updatedProducts: Product[];
    finalizedSale?: Sale;
    finalizedCreditRecord?: CreditSaleRecord;
    cloudCommitted?: boolean;
  }> {
    // 1. Perform side-effect-free local validation first against fresh storage (skip on replay since local stock was already deducted when queued offline)
    const saleLocId = sale.locationId || StorageService.getActiveLocationId();
    const localResult = isReplay
      ? { success: true, updatedProducts: StorageService.getProducts() }
      : StorageService.deductStockForSale(cartItems, saleLocId, false);
    if (!localResult.success) {
      return { ...localResult, cloudCommitted: false };
    }

    let finalizedCreditRecord: CreditSaleRecord | undefined = creditRecord ? { ...creditRecord } : undefined;
    let finalizedSale: Sale = {
      ...sale,
      locationId: saleLocId,
      syncState: 'pending',
      ...(finalizedCreditRecord
        ? {
            creditSaleId: finalizedCreditRecord.id,
            creditSaleNumber: finalizedCreditRecord.creditNumber,
          }
        : {}),
    };
    let cloudCommitted = false;

    const isOnline = typeof navigator === 'undefined' || navigator.onLine;
    if (isOnline && !FirebaseAuthService.isAuthenticated()) {
      return {
        success: false,
        error: 'Cloud authentication session is required to verify stock and finalize checkout while online. Please sign in again.',
        updatedProducts: StorageService.getProducts(),
        cloudCommitted: false,
      };
    }

    // 2. If online and authenticated with Firebase, execute all-in-one atomic Firestore transaction
    if (isOnline && FirebaseAuthService.isAuthenticated()) {
      try {
        await runTransaction(db, async (transaction) => {
          // Idempotency guard inside transaction: reuse single operation ID (finalizedSale.id) so retries never deduct stock or cash twice
          const saleDocRef = doc(db, 'sales', finalizedSale.id);
          const existingSaleSnap = await transaction.get(saleDocRef);
          if (existingSaleSnap.exists()) {
            const committedData = existingSaleSnap.data() as Sale;
            if (committedData.syncState === 'synced') {
              finalizedSale = {
                ...committedData,
                id: committedData.id || finalizedSale.id,
                syncState: 'synced',
                syncError: undefined,
              };
              transaction.delete(doc(db, 'offlineSaleConflicts', finalizedSale.id));
              return;
            }
          }

          // Distinct products involved in this transaction
          const distinctProductIds = Array.from(new Set(cartItems.map(i => i.product.id)));
          const productDocs: { id: string; ref: any; data: Product }[] = [];
          const branchDocs: { prodId: string; ref: any; data?: BranchInventory }[] = [];

          // --- ALL READS FIRST (Firestore transaction requirement) ---
          for (const prodId of distinctProductIds) {
            const productRef = doc(db, 'products', prodId);
            const productSnap = await transaction.get(productRef);
            if (!productSnap.exists()) {
              throw new Error(`Product "${prodId}" does not exist in cloud database catalog. Cannot finalize sale.`);
            }
            productDocs.push({
              id: prodId,
              ref: productRef,
              data: productSnap.data() as Product,
            });

            // Read branch localized stock
            const branchRef = doc(db, 'branch_inventory', `${prodId}_${saleLocId}`);
            const branchSnap = await transaction.get(branchRef);
            if (branchSnap.exists()) {
              branchDocs.push({
                prodId,
                ref: branchRef,
                data: branchSnap.data() as BranchInventory,
              });
            } else {
              branchDocs.push({ prodId, ref: branchRef });
            }
          }

          // R8: Read sequential invoice counter & optional credit counter using branch code and fixed Asia/Yangon date
          const loc = StorageService.getLocations().find(l => l.id === saleLocId);
          const locCode = ((loc?.code || saleLocId || 'MAIN').replace(/[^A-Za-z0-9]/g, '') || 'MAIN').toUpperCase();
          const yyyymmdd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Yangon' })
            .format(new Date())
            .replace(/-/g, '');
          const invCtrRef = doc(db, 'counters', `invoice-${locCode}-${yyyymmdd}`);
          const invCtrSnap = await transaction.get(invCtrRef);

          let crdCtrRef: any = null;
          let crdCtrSnap: any = null;
          if (finalizedCreditRecord) {
            crdCtrRef = doc(db, 'counters', `credit-${locCode}-${yyyymmdd}`);
            crdCtrSnap = await transaction.get(crdCtrRef);
          }

          // Read pre-order if fulfilling one
          let preOrderRef: any = null;
          let preOrderSnap: any = null;
          const activePreOrderId = preOrderId || sale.preOrderId;
          if (activePreOrderId) {
            preOrderRef = doc(db, 'preOrders', activePreOrderId);
            preOrderSnap = await transaction.get(preOrderRef);
          }

          // Read customer if present
          let custDocRef: any = null;
          let custSnap: any = null;
          if (updatedCustomer?.id) {
            custDocRef = doc(db, 'customers', updatedCustomer.id);
            custSnap = await transaction.get(custDocRef);
          }

          // Read current cash drawer if cash is involved
          let cashAmt = 0;
          if (sale.paymentMethod === 'cash') {
            cashAmt = sale.amountPaid || sale.grandTotal || 0;
          } else if (sale.paymentDetails?.cashAmount) {
            cashAmt = sale.paymentDetails.cashAmount;
          } else if (sale.paymentMethod === 'credit' && sale.paymentDetails?.downPaymentMethod === 'cash' && sale.paymentDetails?.downPayment) {
            cashAmt = sale.paymentDetails.downPayment;
          }

          let drawerRef: any = null;
          let drawerSnap: any = null;
          if (cashAmt > 0) {
            drawerRef = doc(db, 'cashDrawer', 'current');
            drawerSnap = await transaction.get(drawerRef);
          }

          // Read authenticated user's verified role and permissions from Firestore (R6: never trust localStorage alone)
          const activeSettings = StorageService.getSettings();
          const currentFbUser = FirebaseAuthService.getFirebaseUser();
          let staffAccessSnap: any = null;
          let staffDocSnap: any = null;
          if (currentFbUser?.uid) {
            staffAccessSnap = await transaction.get(doc(db, 'staffAccess', currentFbUser.uid));
          }
          if (activeSettings.currentStaffId) {
            staffDocSnap = await transaction.get(doc(db, 'staffUsers', activeSettings.currentStaffId));
          }
          const rolePermsSnap = await transaction.get(doc(db, 'rolePermissions', 'global'));

          // --- VALIDATIONS ---
          let livePreOrder: PreOrder | null = null;
          if (preOrderSnap && preOrderSnap.exists()) {
            livePreOrder = preOrderSnap.data() as PreOrder;
            if (livePreOrder.status === 'Completed' || livePreOrder.status === 'Cancelled') {
              throw new Error(`Pre-Order #${livePreOrder.preOrderNumber} has already been ${livePreOrder.status.toLowerCase()} on another terminal.`);
            }
          }
          const preOrderAgreedUnitPrice = livePreOrder
            ? Math.round(
                livePreOrder.unitPrice && livePreOrder.unitPrice > 0
                  ? livePreOrder.unitPrice
                  : (livePreOrder.fullPrice || 0) / Math.max(1, livePreOrder.quantity || 1)
              )
            : null;

          // --- VALIDATIONS: Recompute Line-Item Math, Price Override & Below-Cost Guard (Item 9 & R6) ---
          const fbEmail = (currentFbUser?.email || '').toLowerCase();
          const isBootstrapOwnerEmail = fbEmail === 'phonemyatpaing950@gmail.com' && currentFbUser?.emailVerified === true;
          const cloudRole = (
            isBootstrapOwnerEmail
              ? 'Owner'
              : staffAccessSnap?.exists()
                ? staffAccessSnap.data()?.role
                : staffDocSnap?.exists()
                  ? staffDocSnap.data()?.role
                  : activeSettings.currentStaffRole
          ) as StaffRole || 'Cashier';
          const staffRole: StaffRole = cloudRole;
          const cloudPermsMap = rolePermsSnap?.exists() ? rolePermsSnap.data()?.permissions : StorageService.getRolePermissions();
          const rolePerms = cloudPermsMap?.[staffRole] || StorageService.getRolePermissions()?.[staffRole];
          const isPrivilegedRole = staffRole === 'Owner' || staffRole === 'Manager';
          const canOverridePrice = isPrivilegedRole || Boolean(rolePerms?.canEditPrice);
          const canGiveDiscount = isPrivilegedRole || Boolean(rolePerms?.canGiveDiscount);
          const canApplyFoc = isPrivilegedRole || Boolean(rolePerms?.canApplyFoc);

          if (Array.isArray(finalizedSale.items) && finalizedSale.items.length > 0) {
            let recomputedGrossSubtotal = 0;
            let totalLineDiscounts = 0;
            finalizedSale.items = finalizedSale.items.map(line => {
              const matchedDoc = productDocs.find(p => p.id === line.productId);
              const matchedImeiPair =
                line.imei && Array.isArray(matchedDoc?.data?.imeiPairs)
                  ? matchedDoc!.data.imeiPairs.find(
                      p => p.imei1 === line.imei || (line.imei2 && p.imei2 === line.imei2)
                    )
                  : undefined;
              const pairExactCost =
                matchedImeiPair?.costPrice !== undefined &&
                matchedImeiPair?.costPrice !== null &&
                Number.isFinite(Number(matchedImeiPair.costPrice)) &&
                Number(matchedImeiPair.costPrice) >= 0
                  ? Number(matchedImeiPair.costPrice)
                  : undefined;
              const rawLiveCost = Number(pairExactCost ?? matchedDoc?.data?.costPrice ?? line.costPrice ?? 0);
              const liveCost = Number.isFinite(rawLiveCost) && rawLiveCost >= 0 ? Math.round(rawLiveCost) : 0;
              const hasRecordedLineCost =
                typeof line.costPrice === 'number' && Number.isFinite(line.costPrice) && line.costPrice >= 0;
              // On offline replay, preserve the historical cost snapshot captured at the time of sale (including 0 Ks bonus stock).
              // On live online checkout, use authoritative per-IMEI cost (if serialized) or Firestore catalog AVCO cost.
              const committedCost = isReplay && hasRecordedLineCost ? Math.round(line.costPrice) : liveCost;
              const resolvedFocType = isReplay
                ? (line.focType ?? matchedDoc?.data?.focType)
                : (matchedDoc?.data?.focType ?? line.focType);
              const liveSelling = Math.round(Number(matchedDoc?.data?.sellingPrice ?? line.unitPrice ?? 0));
              const qty = Math.max(1, Number(line.quantity) || 1);
              const unitPrice = line.isFoc ? 0 : Math.round(Number(line.unitPrice) || 0);
              const lineDiscount = line.isFoc ? 0 : Math.max(0, Math.round(Number(line.discount) || 0));
              const lineGross = line.isFoc ? 0 : Math.round(unitPrice * qty);
              const lineFinal = line.isFoc ? 0 : Math.max(0, Math.round(lineGross - lineDiscount));

              if (line.isFoc && !canApplyFoc) {
                throw new Error(`Permission Denied: Role "${staffRole}" is not authorized to issue FOC items.`);
              }
              if (!line.isFoc) {
                // Allow approved Pre-Order agreed unit price without triggering a false Price Override block for cashiers
                const matchesPreOrderPrice =
                  preOrderAgreedUnitPrice !== null &&
                  preOrderAgreedUnitPrice > 0 &&
                  Math.abs(unitPrice - preOrderAgreedUnitPrice) <= 2;
                // R6 Fix: Price override strictly requires canOverridePrice (canEditPrice), never bypassed by canGiveDiscount
                if (liveSelling > 0 && unitPrice !== liveSelling && !canOverridePrice && !matchesPreOrderPrice) {
                  throw new Error(
                    `Price Override Denied: "${line.name}" was submitted at ${unitPrice.toLocaleString()} Ks instead of catalog price ${liveSelling.toLocaleString()} Ks.`
                  );
                }
                if (
                  line.finalPrice !== undefined &&
                  Math.abs(Math.round(Number(line.finalPrice)) - lineFinal) > 2
                ) {
                  throw new Error(
                    `Line Item Total Mismatch: "${line.name}" expected ${lineFinal.toLocaleString()} Ks (${unitPrice.toLocaleString()} × ${qty} - ${lineDiscount.toLocaleString()} Ks) but received ${Math.round(Number(line.finalPrice)).toLocaleString()} Ks.`
                  );
                }
                if (lineDiscount > 0 && !canGiveDiscount) {
                  throw new Error(`Discount Denied: Role "${staffRole}" is not authorized to grant line discounts.`);
                }
                if (committedCost > 0 && (unitPrice < committedCost || lineFinal < committedCost * qty) && !isPrivilegedRole) {
                  throw new Error(
                    `Below-Cost Protection: "${line.name}" cannot be sold below unit cost (${committedCost.toLocaleString()} Ks) without Owner/Manager authorization.`
                  );
                }
              }

              recomputedGrossSubtotal += lineGross;
              totalLineDiscounts += lineDiscount;
              return {
                ...line,
                costPrice: committedCost,
                ...(resolvedFocType ? { focType: resolvedFocType } : {}),
                unitPrice,
                discount: lineDiscount,
                finalPrice: lineFinal,
              };
            });

            // PointOfSale sets discountTotal = itemDiscounts + globalDiscountAmount; never subtract itemDiscounts twice
            const submittedDiscountTotal = Math.max(0, Math.round(Number(finalizedSale.discountTotal) || 0));
            const effectiveTotalDiscount = Math.max(totalLineDiscounts, submittedDiscountTotal);
            const orderLevelDiscount = Math.max(0, effectiveTotalDiscount - totalLineDiscounts);

            if (orderLevelDiscount > 0 && !canGiveDiscount) {
              throw new Error(`Discount Denied: Role "${staffRole}" is not authorized to grant order discounts.`);
            }
            const taxTotal = Math.round(Number(finalizedSale.taxTotal) || 0);
            const submittedDepositDeducted = Math.max(0, Math.round(Number(finalizedSale.depositDeducted) || 0));
            const authoritativeDeposit = livePreOrder
              ? (livePreOrder.depositRefunded ? 0 : Math.max(0, Math.round(Number(livePreOrder.depositAmount) || 0)))
              : submittedDepositDeducted;
            if (livePreOrder && Math.abs(submittedDepositDeducted - authoritativeDeposit) > 2) {
              throw new Error(
                `Pre-Order Deposit Mismatch: Submitted deposit (${submittedDepositDeducted.toLocaleString()} Ks) does not match live Pre-Order deposit (${authoritativeDeposit.toLocaleString()} Ks).`
              );
            }

            // Validate loyalty points redeemed against live customer balance in Firestore
            const submittedPointsRedeemed = Math.max(0, Math.round(Number(finalizedSale.pointsRedeemed) || 0));
            if (submittedPointsRedeemed > 0) {
              const liveCustPoints = custSnap && custSnap.exists()
                ? Math.max(0, Math.round(Number((custSnap.data() as Customer).loyaltyPoints) || 0))
                : 0;
              if (!custDocRef || submittedPointsRedeemed > liveCustPoints) {
                throw new Error(
                  `Loyalty Points Conflict: Requested ${submittedPointsRedeemed.toLocaleString()} pts exceeds customer's live balance (${liveCustPoints.toLocaleString()} pts).`
                );
              }
            }

            const expectedGrandTotal = Math.max(
              0,
              Math.round(recomputedGrossSubtotal - effectiveTotalDiscount + taxTotal - authoritativeDeposit - submittedPointsRedeemed)
            );
            const submittedGrandTotal = Math.round(Number(finalizedSale.grandTotal) || 0);

            if (Math.abs(expectedGrandTotal - submittedGrandTotal) > 5) {
              throw new Error(
                `Invoice Total Mismatch: Computed total (${expectedGrandTotal.toLocaleString()} Ks) does not match submitted total (${submittedGrandTotal.toLocaleString()} Ks).`
              );
            }

            // Commit the authoritative computed totals onto the sale record
            finalizedSale.subtotal = recomputedGrossSubtotal;
            finalizedSale.discountTotal = effectiveTotalDiscount;
            finalizedSale.depositDeducted = livePreOrder ? authoritativeDeposit : finalizedSale.depositDeducted;
            finalizedSale.pointsRedeemed = submittedPointsRedeemed;
            finalizedSale.grandTotal = expectedGrandTotal;
          }

          for (const prodInfo of productDocs) {
            const liveProd = prodInfo.data;
            const soldItemsOfProd = cartItems.filter(c => c.product.id === prodInfo.id);
            const totalQtySold = soldItemsOfProd.reduce((s, i) => s + i.quantity, 0);
            const isBlockedStatus =
              liveProd.itemStatus === 'Quarantined' ||
              liveProd.itemStatus === 'Pending RMA' ||
              liveProd.itemStatus === 'Written-Off';
            const liveSellable = isBlockedStatus ? 0 : Math.max(0, liveProd.stock || 0);

            if (totalQtySold > liveSellable) {
              throw new Error(
                `Cloud Stock Conflict: "${liveProd.name}" only has ${liveSellable} sellable units in cloud database. Another terminal may have just finalized a sale.`
              );
            }

            // Also check branch-scoped inventory if available
            const branchInfo = branchDocs.find(b => b.prodId === prodInfo.id);
            if (branchInfo?.data) {
              const branchAvail = branchInfo.data.availableStock ?? branchInfo.data.onHandStock ?? 0;
              if (totalQtySold > branchAvail) {
                throw new Error(
                  `Branch Stock Conflict: "${liveProd.name}" only has ${branchAvail} available units at this location.`
                );
              }
            }

            const usedImeis = soldItemsOfProd.map(i => i.selectedImei).filter(Boolean) as string[];
            const usedImei2s = soldItemsOfProd.map(i => i.selectedImei2).filter(Boolean) as string[];
            const allUsedImeis = [...usedImeis, ...usedImei2s];

            // Verify IMEIs are still available in cloud database & belong to this branch (not In-Transit, Quarantined, or at another branch)
            for (const imei of usedImeis) {
              const matchedPair = liveProd.imeiPairs?.find(p => p.imei1 === imei);
              const hasImei = liveProd.imeiList?.includes(imei) || Boolean(matchedPair);
              if (!hasImei) {
                throw new Error(
                  `Multi-Device Conflict: IMEI "${imei}" for "${liveProd.name}" was already sold or transferred on another terminal!`
                );
              }
              if (matchedPair) {
                if (
                  matchedPair.status === 'In Transit' ||
                  matchedPair.status === 'Quarantined' ||
                  matchedPair.status === 'Pending RMA' ||
                  matchedPair.status === 'Written-Off' ||
                  matchedPair.status === 'Sold'
                ) {
                  throw new Error(
                    `IMEI Status Conflict: IMEI "${imei}" for "${liveProd.name}" is currently "${matchedPair.status}" in Cloud and cannot be sold.`
                  );
                }
                if (matchedPair.locationId && matchedPair.locationId !== saleLocId) {
                  throw new Error(
                    `Branch Ownership Conflict: IMEI "${imei}" for "${liveProd.name}" belongs to ${matchedPair.locationName || matchedPair.locationId}, not this checkout branch.`
                  );
                }
              }
            }

            for (const imei2 of usedImei2s) {
              const matchedPair2 = liveProd.imeiPairs?.find(p => p.imei2 === imei2);
              const hasImei2 = liveProd.imeiList?.includes(imei2) || Boolean(matchedPair2);
              if (!hasImei2) {
                throw new Error(
                  `Multi-Device Conflict: Secondary IMEI "${imei2}" for "${liveProd.name}" was already sold on another terminal!`
                );
              }
              if (matchedPair2) {
                if (
                  matchedPair2.status === 'In Transit' ||
                  matchedPair2.status === 'Quarantined' ||
                  matchedPair2.status === 'Pending RMA' ||
                  matchedPair2.status === 'Written-Off' ||
                  matchedPair2.status === 'Sold'
                ) {
                  throw new Error(
                    `IMEI Status Conflict: Secondary IMEI "${imei2}" for "${liveProd.name}" is currently "${matchedPair2.status}" in Cloud.`
                  );
                }
                if (matchedPair2.locationId && matchedPair2.locationId !== saleLocId) {
                  throw new Error(
                    `Branch Ownership Conflict: Secondary IMEI "${imei2}" belongs to ${matchedPair2.locationName || matchedPair2.locationId}, not this checkout branch.`
                  );
                }
              }
            }

            // --- WRITES: Product, Branch Inventory, Device Units ---
            const newStock = Math.max(0, (liveProd.stock || 0) - totalQtySold);
            const updatedImeiList = liveProd.imeiList ? liveProd.imeiList.filter(im => !allUsedImeis.includes(im)) : undefined;
            const updatedImeiPairs = liveProd.imeiPairs
              ? liveProd.imeiPairs.filter(p => !usedImeis.includes(p.imei1) && (!p.imei2 || !usedImei2s.includes(p.imei2)))
              : undefined;
            const latestRemainingPair =
              updatedImeiPairs && updatedImeiPairs.length > 0
                ? [...updatedImeiPairs].reverse().find(p => p.costPrice !== undefined && Number(p.costPrice) >= 0)
                : undefined;

            transaction.update(prodInfo.ref, sanitizeForFirestore({
              stock: newStock,
              imeiList: updatedImeiList || [],
              imeiPairs: updatedImeiPairs || [],
              ...(latestRemainingPair?.costPrice !== undefined
                ? { costPrice: Math.round(Number(latestRemainingPair.costPrice)) }
                : {}),
              updatedAt: new Date().toISOString(),
              lastModifiedAt: new Date().toISOString(),
            }));

            // Write updated localized branch inventory
            if (branchInfo) {
              const currentOnHand = branchInfo.data?.onHandStock ?? liveProd.stock ?? 0;
              const currentReserved = branchInfo.data?.reservedStock ?? 0;
              const newBranchOnHand = Math.max(0, currentOnHand - totalQtySold);
              const newBranchAvail = Math.max(0, newBranchOnHand - currentReserved);

              transaction.set(branchInfo.ref, sanitizeForFirestore({
                id: `${prodInfo.id}_${saleLocId}`,
                productId: prodInfo.id,
                locationId: saleLocId,
                onHandStock: newBranchOnHand,
                reservedStock: currentReserved,
                availableStock: newBranchAvail,
                minThreshold: branchInfo.data?.minThreshold || liveProd.minStockAlert || 2,
                localSellingPrice: branchInfo.data?.localSellingPrice || liveProd.sellingPrice,
                updatedAt: new Date().toISOString(),
              }), { merge: true });
            }

            // Update device_units status for serialized devices sold
            for (const imei of allUsedImeis) {
              const deviceRef = doc(db, 'device_units', imei);
              transaction.set(deviceRef, sanitizeForFirestore({
                imei,
                productId: prodInfo.id,
                currentLocationId: saleLocId,
                status: 'sold',
                soldInvoiceId: finalizedSale.id,
                soldAt: new Date().toISOString(),
              }), { merge: true });
            }
          }

          // --- WRITES: Sequential Counters (Item 4 & R8: Always assign authoritative sequential invoice & credit numbers with branch code & Myanmar date) ---
          const currentInvSeq = invCtrSnap.exists() ? (invCtrSnap.data()?.seq || 0) : 0;
          const nextInvSeq = currentInvSeq + 1;
          transaction.set(invCtrRef, { seq: nextInvSeq, branchCode: locCode, date: yyyymmdd, updatedAt: new Date().toISOString() }, { merge: true });

          const invPrefix = (activeSettings.invoicePrefix || 'INV').replace(/-+$/, '');
          finalizedSale.invoiceNumber = `${invPrefix}-${locCode}-${yyyymmdd}-${String(nextInvSeq).padStart(4, '0')}`;

          if (finalizedCreditRecord && crdCtrRef) {
            const currentCrdSeq = crdCtrSnap?.exists() ? (crdCtrSnap.data()?.seq || 0) : 0;
            const nextCrdSeq = currentCrdSeq + 1;
            transaction.set(crdCtrRef, { seq: nextCrdSeq, branchCode: locCode, date: yyyymmdd, updatedAt: new Date().toISOString() }, { merge: true });
            finalizedCreditRecord.creditNumber = `CRD-${locCode}-${yyyymmdd}-${String(nextCrdSeq).padStart(4, '0')}`;
            finalizedCreditRecord.invoiceNumber = finalizedSale.invoiceNumber;
            finalizedSale.creditSaleNumber = finalizedCreditRecord.creditNumber;
            finalizedSale.creditSaleId = finalizedCreditRecord.id;
          }

          // --- WRITES: Sale Document ---
          finalizedSale.syncState = 'synced';
          finalizedSale.syncError = undefined;
          finalizedSale.archived = finalizedSale.status === 'voided' ? true : Boolean(finalizedSale.archived);
          transaction.set(saleDocRef, sanitizeForFirestore({
            ...finalizedSale,
            archived: finalizedSale.archived,
            locationId: saleLocId,
            syncedAt: new Date().toISOString(),
          }));
          transaction.delete(doc(db, 'offlineSaleConflicts', finalizedSale.id));

          // --- WRITES: Credit Record ---
          if (finalizedCreditRecord) {
            const creditDocRef = doc(db, 'creditSales', finalizedCreditRecord.id);
            transaction.set(creditDocRef, sanitizeForFirestore({
              ...finalizedCreditRecord,
              syncedAt: new Date().toISOString(),
            }));
          }

          // --- WRITES: Pre-Order Completion ---
          if (preOrderRef && preOrderSnap && preOrderSnap.exists()) {
            transaction.update(preOrderRef, sanitizeForFirestore({
              status: 'Completed',
              fulfilledDate: new Date().toISOString(),
              fulfilledSaleId: finalizedSale.id,
              fulfilledInvoiceNumber: finalizedSale.invoiceNumber,
              fulfilledBy: finalizedSale.soldBy || 'Cashier',
              updatedAt: new Date().toISOString(),
            }));
          }

          // --- WRITES: Atomic Customer Increment ---
          if (custDocRef && updatedCustomer?.id) {
            const pointsDelta = (finalizedSale.pointsEarned || 0) - (finalizedSale.pointsRedeemed || 0);
            const creditDelta = finalizedCreditRecord ? (finalizedCreditRecord.remainingBalance || 0) : 0;
            if (custSnap && custSnap.exists()) {
              const liveCust = custSnap.data() as Customer;
              const newLoyalty = Math.max(0, (liveCust.loyaltyPoints || 0) + pointsDelta);
              const newCreditBal = Math.max(0, (liveCust.outstandingCreditBalance || 0) + creditDelta);
              transaction.update(custDocRef, {
                totalSpent: increment(Math.round(finalizedSale.grandTotal || 0)),
                totalVisits: increment(1),
                loyaltyPoints: newLoyalty,
                ...(creditDelta > 0 ? { outstandingCreditBalance: newCreditBal } : {}),
                updatedAt: new Date().toISOString(),
              });
            } else {
              transaction.set(custDocRef, sanitizeForFirestore(updatedCustomer), { merge: true });
            }
          }

          // --- WRITES: Atomic Cash Drawer Update & Per-Shift Entry (Item 8 & R9) ---
          if (drawerRef && cashAmt > 0) {
            const nowIso = new Date().toISOString();
            const roundedCashAmt = Math.round(cashAmt);
            const cashierId = finalizedSale.soldById || finalizedSale.soldBy || activeSettings.currentStaffId || 'cashier';
            const terminalId = StorageService.getTerminalId();
            const txEntry = {
              id: `tx-sale-${finalizedSale.id}`,
              timestamp: nowIso,
              type: 'in' as const,
              entryType: 'sale' as const,
              description: finalizedCreditRecord
                ? `Credit Down Payment #${finalizedCreditRecord.creditNumber} (${finalizedSale.customerName})`
                : `POS Invoice #${finalizedSale.invoiceNumber} (${finalizedSale.customerName})`,
              amount: roundedCashAmt,
              cashierId,
              terminalId,
            };
            const localDrawer = StorageService.getCashDrawer();
            const liveDrawer = drawerSnap && drawerSnap.exists() ? (drawerSnap.data() as CashDrawerRecord) : undefined;
            const activeShiftId = liveDrawer?.id || localDrawer.id || `shift-${yyyymmdd}`;

            // Write immutable per-shift drawer entry document (R9)
            const shiftEntryRef = doc(db, 'cashDrawerShifts', activeShiftId, 'entries', txEntry.id);
            transaction.set(shiftEntryRef, sanitizeForFirestore({
              ...txEntry,
              shiftId: activeShiftId,
              locationId: saleLocId,
              updatedAt: nowIso,
            }));

            if (liveDrawer) {
              const existingTxs = Array.isArray(liveDrawer.transactions) ? liveDrawer.transactions : [];
              const alreadyBooked = existingTxs.some(t => t.id === txEntry.id);
              if (!alreadyBooked) {
                transaction.update(drawerRef, {
                  cashSales: increment(roundedCashAmt),
                  expectedInDrawer: increment(roundedCashAmt),
                  totalCashIn: increment(roundedCashAmt),
                  transactions: arrayUnion(sanitizeForFirestore(txEntry)),
                  syncedAt: nowIso,
                });
              }
            } else {
              const openingFloat = Math.round(Number(localDrawer.openingFloat || localDrawer.openingBalance || 0));
              transaction.set(drawerRef, sanitizeForFirestore({
                id: activeShiftId,
                date: localDrawer.date || nowIso.slice(0, 10),
                openedAt: localDrawer.openedAt || nowIso,
                openedBy: localDrawer.openedBy || finalizedSale.soldBy || 'Cashier',
                status: 'open',
                openingFloat,
                cashSales: roundedCashAmt,
                cashInManual: [],
                cashOutManual: [],
                totalCashIn: roundedCashAmt,
                totalCashOut: 0,
                expectedInDrawer: openingFloat + roundedCashAmt,
                transactions: [txEntry],
                syncedAt: nowIso,
              }), { merge: true });
            }
          }

          // --- WRITES: Atomic Audit Log ---
          const auditId = `audit-sale-${finalizedSale.id}`;
          const auditRef = doc(db, 'auditLogs', auditId);
          transaction.set(auditRef, sanitizeAuditLogForFirestore({
            id: auditId,
            timestamp: new Date().toISOString(),
            staffId: finalizedSale.soldById || finalizedSale.soldBy || 'cashier',
            staffName: finalizedSale.soldBy || 'Cashier',
            staffRole: staffRole,
            actionType: 'SALE_CREATED',
            category: 'sales',
            severity: 'success',
            summary: `Completed Sale #${finalizedSale.invoiceNumber} for ${finalizedSale.customerName} (${Math.round(finalizedSale.grandTotal).toLocaleString()} Ks)`,
            details: {
              targetId: finalizedSale.id,
              invoiceNumber: finalizedSale.invoiceNumber,
              customerName: finalizedSale.customerName,
              amount: Math.round(finalizedSale.grandTotal),
              paymentMethod: finalizedSale.paymentMethod,
            },
          }));
        });

        cloudCommitted = true;
        this.updateStatus({ lastSyncedAt: new Date(), error: null });
      } catch (cloudErr: any) {
        console.error('[FirestoreSync] Atomic transaction failed:', cloudErr);
        return {
          success: false,
          error: cloudErr.message || 'Atomic transaction failed due to a database concurrency conflict. Please try again.',
          updatedProducts: StorageService.getProducts(),
          cloudCommitted: false,
        };
      }
    }

    // 3. Only commit local branch_inventory decrements on initial checkout (skip on replay since local branch stock was already decremented when queued offline)
    if (!isReplay) {
      const distinctProductIds = Array.from(new Set(cartItems.map(c => c.product.id)));
      for (const productId of distinctProductIds) {
        const totalQtySold = cartItems
          .filter(c => c.product.id === productId)
          .reduce((s, i) => s + i.quantity, 0);
        try {
          StorageService.updateBranchStock(productId, saleLocId, -totalQtySold, 0, false);
        } catch (branchStockErr) {
          console.warn('Failed to update local branch stock after checkout:', branchStockErr);
        }
      }
    }

    return {
      ...localResult,
      finalizedSale,
      finalizedCreditRecord,
      cloudCommitted,
    };
  }

  /**
   * Executes an atomic Firestore transaction for item or full sale refunds:
   * Enforces quantity and amount caps against live cloud state, restores product & branch stock,
   * resets device_units/{imei} status back to 'in_stock', reverses customer spend/credit balance,
   * and records cash drawer outflow + audit log atomically.
   */
  public async executeAtomicRefundTransaction(params: {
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
  }): Promise<{ success: boolean; error?: string }> {
    if (!FirebaseAuthService.isAuthenticated() || typeof navigator === 'undefined' || !navigator.onLine) {
      StorageService.processItemRefund(params);
      StorageService.enqueuePendingOfflineRefund(params);
      return { success: true };
    }

    try {
      let committedSaleUpdate: Sale | null = null;
      const committedProductUpdates = new Map<string, Product>();
      let committedCustomerUpdate: Customer | null = null;
      let committedCreditUpdate: CreditSaleRecord | null = null;
      let committedDrawerUpdate: CashDrawerRecord | null = null;
      const committedDamageLogs: DamageLog[] = [];

      await runTransaction(db, async (transaction) => {
        // 1. Read live Sale document
        const saleRef = doc(db, 'sales', params.saleId);
        const saleSnap = await transaction.get(saleRef);
        if (!saleSnap.exists()) {
          throw new Error('Sale record not found in cloud database.');
        }
        const liveSale = saleSnap.data() as Sale;
        const saleLocId = liveSale.locationId || StorageService.getActiveLocationId();

        // 2. Read all affected Products & Branch Inventory documents first
        const distinctProdIds = Array.from(new Set(params.itemsToRefund.map(i => i.productId).filter(Boolean)));
        const prodSnaps = new Map<string, { ref: any; data?: Product }>();
        const branchSnaps = new Map<string, { ref: any; data?: BranchInventory }>();

        for (const pid of distinctProdIds) {
          const pRef = doc(db, 'products', pid);
          const pSnap = await transaction.get(pRef);
          prodSnaps.set(pid, { ref: pRef, data: pSnap.exists() ? (pSnap.data() as Product) : undefined });

          const bRef = doc(db, 'branch_inventory', `${pid}_${saleLocId}`);
          const bSnap = await transaction.get(bRef);
          branchSnaps.set(pid, { ref: bRef, data: bSnap.exists() ? (bSnap.data() as BranchInventory) : undefined });
        }

        // Read Customer if linked
        let custRef: any = null;
        let custSnap: any = null;
        if (liveSale.customerId) {
          custRef = doc(db, 'customers', liveSale.customerId);
          custSnap = await transaction.get(custRef);
        }

        // Read CreditSaleRecord if credit sale (Item M-b & R8: match strictly by ID, never by invoiceNumber)
        let creditRef: any = null;
        let creditSnap: any = null;
        const linkedCreditId =
          liveSale.creditSaleId ||
          liveSale.paymentDetails?.creditSaleId ||
          (liveSale.paymentMethod === 'credit'
            ? StorageService.getCreditSales().find(cs => cs.saleId === liveSale.id)?.id
            : undefined);
        if (linkedCreditId) {
          creditRef = doc(db, 'creditSales', linkedCreditId);
          creditSnap = await transaction.get(creditRef);
        }

        // Read Cash Drawer if cash_drawer refund
        const fundingSource = params.refundFundingSource ||
          (params.refundMethod && params.refundMethod.toLowerCase().includes('cash') && !params.refundMethod.toLowerCase().includes('kpay')
            ? 'cash_drawer'
            : 'digital_cash_pool');

        let drawerRef: any = null;
        let drawerSnap: any = null;
        if (fundingSource === 'cash_drawer') {
          drawerRef = doc(db, 'cashDrawer', 'current');
          drawerSnap = await transaction.get(drawerRef);
        }

        // 3. Validate refund caps & IMEIs strictly against live sale items (Item 5: Cap per-line refund amount & verify original sale IMEI)
        let computedRefundTotal = 0;
        const refundItemsList: any[] = [];
        const updatedSaleItems = [...(liveSale.items || [])];

        const getRawLineNet = (line: any): number => {
          if (!line || line.isFoc) return 0;
          const q = Math.max(1, Number(line.quantity) || 1);
          const gross = Math.round((Number(line.unitPrice) || 0) * q);
          const disc = Math.max(0, Math.round(Number(line.discount) || 0));
          const netAfterDisc = Math.max(0, gross - disc);
          return line.finalPrice !== undefined
            ? Math.min(Math.max(0, Math.round(Number(line.finalPrice))), netAfterDisc)
            : netAfterDisc;
        };

        const sumOfAllLineNets = updatedSaleItems.reduce((sum, l) => sum + getRawLineNet(l), 0);
        const invoicePayableCap = Math.max(0, Math.round(Number(liveSale.grandTotal) || 0));

        const getEffectiveLineNetTotal = (line: any): number => {
          const rawNet = getRawLineNet(line);
          if (sumOfAllLineNets > 0 && invoicePayableCap < sumOfAllLineNets) {
            return Math.round((rawNet * invoicePayableCap) / sumOfAllLineNets);
          }
          return rawNet;
        };

        for (const req of params.itemsToRefund) {
          if (req.quantity <= 0) continue;

          const cleanReqImei = String(req.imei || '').trim();
          const cleanReqImei2 = String(req.imei2 || '').trim();
          let matchedIdx = -1;

          if (cleanReqImei) {
            // Strict IMEI match: never fall back to a generic productId match if an IMEI was specified
            matchedIdx = updatedSaleItems.findIndex(
              i =>
                i.productId === req.productId &&
                (String(i.imei || '').trim() === cleanReqImei ||
                  String(i.imei2 || '').trim() === cleanReqImei)
            );
            if (matchedIdx === -1) {
              throw new Error(
                `Invalid Refund IMEI: IMEI "${cleanReqImei}" was not sold for "${req.name || req.productId}" on Invoice #${liveSale.invoiceNumber}.`
              );
            }
          } else if (
            typeof (req as any).lineIndex === 'number' &&
            updatedSaleItems[(req as any).lineIndex]?.productId === req.productId
          ) {
            matchedIdx = (req as any).lineIndex;
          } else {
            // Find candidate lines for this productId that still have sufficient returnable quantity
            const candidateIndices = updatedSaleItems
              .map((item, idx) => ({ item, idx }))
              .filter(({ item }) => {
                if (item.productId !== req.productId) return false;
                const rem = (item.quantity || 1) - (item.refundedQuantity || 0);
                return rem >= req.quantity;
              });

            if (candidateIndices.length > 0) {
              // Prefer line matching requested finalPrice / unitPrice, otherwise lowest unit net price first
              const reqUnitTarget =
                req.finalPrice !== undefined && req.quantity > 0
                  ? Math.round(Number(req.finalPrice) / Math.max(1, Number(req.quantity)))
                  : req.unitPrice !== undefined
                    ? Math.round(Number(req.unitPrice))
                    : undefined;

              if (reqUnitTarget !== undefined) {
                const exactMatch = candidateIndices.find(({ item }) => {
                  const lineUnitNet = Math.round(
                    getEffectiveLineNetTotal(item) / Math.max(1, Number(item.quantity) || 1)
                  );
                  return (
                    Math.abs(lineUnitNet - reqUnitTarget) <= 2 ||
                    Math.abs(Math.round(Number(item.unitPrice) || 0) - reqUnitTarget) <= 2
                  );
                });
                if (exactMatch) {
                  matchedIdx = exactMatch.idx;
                }
              }

              if (matchedIdx === -1) {
                candidateIndices.sort(
                  (a, b) =>
                    getEffectiveLineNetTotal(a.item) / Math.max(1, a.item.quantity || 1) -
                    getEffectiveLineNetTotal(b.item) / Math.max(1, b.item.quantity || 1)
                );
                matchedIdx = candidateIndices[0].idx;
              }
            } else {
              matchedIdx = updatedSaleItems.findIndex(i => i.productId === req.productId);
            }
          }

          if (matchedIdx === -1) {
            throw new Error(`Item "${req.name}" does not exist on Invoice #${liveSale.invoiceNumber}.`);
          }

          const targetLine = { ...updatedSaleItems[matchedIdx] };
          const origImei1 = String(targetLine.imei || '').trim();
          const origImei2 = String(targetLine.imei2 || '').trim();

          // If the original sale line was serialized with an IMEI, verify any supplied IMEIs match it
          if (cleanReqImei && origImei1 && cleanReqImei !== origImei1 && cleanReqImei !== origImei2) {
            throw new Error(
              `Invalid Refund IMEI: "${cleanReqImei}" does not match original sale IMEI "${origImei1}".`
            );
          }
          if (cleanReqImei2 && origImei2 && cleanReqImei2 !== origImei2 && cleanReqImei2 !== origImei1) {
            throw new Error(
              `Invalid Refund Secondary IMEI: "${cleanReqImei2}" does not match original sale IMEI "${origImei2}".`
            );
          }

          const remainingReturnable = (targetLine.quantity || 1) - (targetLine.refundedQuantity || 0);
          if (req.quantity > remainingReturnable) {
            throw new Error(
              `Refund Quantity Exceeded: Cannot refund ${req.quantity} unit(s) of "${req.name}" (only ${remainingReturnable} remaining refundable).`
            );
          }

          const prevImeis = targetLine.refundedImeis || [];
          const verifiedImeiToReturn = cleanReqImei || origImei1 || undefined;
          const verifiedImei2ToReturn = cleanReqImei2 ? origImei2 || cleanReqImei2 : origImei2 || undefined;

          if (verifiedImeiToReturn && prevImeis.includes(verifiedImeiToReturn)) {
            throw new Error(
              `Duplicate IMEI Refund: IMEI "${verifiedImeiToReturn}" has already been refunded on Invoice #${liveSale.invoiceNumber}.`
            );
          }

          targetLine.refundedQuantity = (targetLine.refundedQuantity || 0) + req.quantity;
          if (verifiedImeiToReturn) {
            targetLine.refundedImeis = [...prevImeis, verifiedImeiToReturn];
          }
          updatedSaleItems[matchedIdx] = targetLine;

          const effectiveLineNet = getEffectiveLineNetTotal(targetLine);
          const unitNet = effectiveLineNet / Math.max(1, targetLine.quantity || 1);
          const maxLineRefund = Math.round(unitNet * req.quantity);

          if (req.refundAmount !== undefined && Math.round(Number(req.refundAmount)) > maxLineRefund + 2) {
            throw new Error(
              `Refund Amount Exceeded: Requested ${Math.round(Number(req.refundAmount)).toLocaleString()} Ks for "${targetLine.name || req.name}" exceeds refundable line value of ${maxLineRefund.toLocaleString()} Ks.`
            );
          }

          const lineRefund = req.refundAmount > 0
            ? Math.min(Math.round(req.refundAmount), maxLineRefund)
            : maxLineRefund;
          computedRefundTotal += lineRefund;

          const lineUnitCost =
            Number((targetLine as any).unitCost) > 0
              ? Number((targetLine as any).unitCost)
              : Number((targetLine as any).costPrice) > 0
                ? Number((targetLine as any).costPrice)
                : undefined;

          refundItemsList.push({
            productId: targetLine.productId,
            name: targetLine.name || req.name,
            quantity: req.quantity,
            unitPrice: targetLine.unitPrice,
            unitCost: lineUnitCost,
            finalPrice: effectiveLineNet,
            refundAmount: lineRefund,
            imei: verifiedImeiToReturn,
            imei2: verifiedImei2ToReturn,
            restocked: params.restockItems,
          });
        }

        if (refundItemsList.length === 0) {
          throw new Error('No valid refundable items specified.');
        }

        const currentRefundedSum = (liveSale.refundHistory || []).reduce((acc, r) => acc + (r.totalRefundAmount || 0), 0);
        const maxRefundableAmount = Math.max(0, (liveSale.grandTotal || 0) - currentRefundedSum);

        if (
          params.totalRefundAmount > 0 &&
          Math.round(params.totalRefundAmount) > computedRefundTotal + 2
        ) {
          throw new Error(
            `Refund Amount Exceeded: Requested total (${Math.round(params.totalRefundAmount).toLocaleString()} Ks) exceeds refundable line items total (${computedRefundTotal.toLocaleString()} Ks).`
          );
        }

        const requestedTotal = params.totalRefundAmount > 0
          ? Math.min(Math.round(params.totalRefundAmount), computedRefundTotal)
          : computedRefundTotal;

        if (requestedTotal > maxRefundableAmount) {
          throw new Error(
            `Refund Amount Exceeded: Requested ${requestedTotal.toLocaleString()} Ks exceeds remaining refundable invoice balance of ${maxRefundableAmount.toLocaleString()} Ks.`
          );
        }

        const effectiveRefundAmount = Math.min(requestedTotal, maxRefundableAmount);

        // 4. Write Product, Branch Inventory, and Device Units restock (or defective quarantine) updates
        if (params.restockItems) {
          for (const pid of distinctProdIds) {
            const pEntry = prodSnaps.get(pid);
            const bEntry = branchSnaps.get(pid);
            const linesForProd = refundItemsList.filter(r => r.productId === pid);
            const qtyRestocked = linesForProd.reduce((s, r) => s + r.quantity, 0);
            const returnedImeis = linesForProd.flatMap(r => [r.imei, r.imei2]).filter(Boolean) as string[];
            const nowIso = new Date().toISOString();

            if (pEntry?.data) {
              const liveProd = pEntry.data;
              const newStock = (liveProd.stock || 0) + qtyRestocked;
              const mergedImeiList =
                liveProd.imeiList || returnedImeis.length > 0
                  ? Array.from(new Set([...(liveProd.imeiList || []), ...returnedImeis]))
                  : undefined;

              // Reconstruct / restore imeiPairs entries with original Hybrid Cost & branch locationId
              const updatedPairs = Array.isArray(liveProd.imeiPairs) ? [...liveProd.imeiPairs] : [];
              let pairsMutated = false;
              for (const line of linesForProd) {
                const cleanImei1 = line.imei ? String(line.imei).trim() : '';
                if (!cleanImei1) continue;
                const cleanImei2 = line.imei2 ? String(line.imei2).trim() : undefined;
                const restoredCost = line.unitCost || liveProd.costPrice;
                const existingIdx = updatedPairs.findIndex(
                  p => p.imei1 === cleanImei1 || p.imei2 === cleanImei1
                );
                if (existingIdx >= 0) {
                  updatedPairs[existingIdx] = {
                    ...updatedPairs[existingIdx],
                    status: 'Available',
                    locationId: saleLocId,
                    ...(restoredCost && !updatedPairs[existingIdx].costPrice ? { costPrice: restoredCost } : {}),
                  };
                } else {
                  updatedPairs.push({
                    imei1: cleanImei1,
                    ...(cleanImei2 ? { imei2: cleanImei2 } : {}),
                    status: 'Available',
                    locationId: saleLocId,
                    costPrice: restoredCost,
                    receivedDate: nowIso,
                  });
                }
                pairsMutated = true;
              }

              const cleanedQuarantinedImeis = Array.isArray(liveProd.quarantinedImeis)
                ? liveProd.quarantinedImeis.filter(im => !returnedImeis.includes(im))
                : undefined;

              transaction.update(pEntry.ref, sanitizeForFirestore({
                stock: newStock,
                ...(mergedImeiList ? { imeiList: mergedImeiList } : {}),
                ...(pairsMutated ? { imeiPairs: updatedPairs } : {}),
                ...(cleanedQuarantinedImeis !== undefined ? { quarantinedImeis: cleanedQuarantinedImeis } : {}),
                ...(newStock > 0 && liveProd.itemStatus === 'Quarantined' ? { itemStatus: 'Available' } : {}),
                updatedAt: nowIso,
                lastModifiedAt: nowIso,
              }));

              committedProductUpdates.set(pid, {
                ...liveProd,
                id: pid,
                stock: newStock,
                ...(mergedImeiList ? { imeiList: mergedImeiList } : {}),
                ...(pairsMutated ? { imeiPairs: updatedPairs } : {}),
                ...(cleanedQuarantinedImeis !== undefined ? { quarantinedImeis: cleanedQuarantinedImeis } : {}),
              });
            }

            if (bEntry) {
              const curOnHand = bEntry.data?.onHandStock ?? pEntry?.data?.stock ?? 0;
              const curReserved = bEntry.data?.reservedStock ?? 0;
              const newOnHand = curOnHand + qtyRestocked;
              transaction.set(bEntry.ref, sanitizeForFirestore({
                id: `${pid}_${saleLocId}`,
                productId: pid,
                locationId: saleLocId,
                onHandStock: newOnHand,
                reservedStock: curReserved,
                availableStock: Math.max(0, newOnHand - curReserved),
                updatedAt: nowIso,
              }), { merge: true });
            }

            // Reset device_units/{imei} status back to 'in_stock'
            for (const imei of returnedImeis) {
              const devRef = doc(db, 'device_units', imei);
              transaction.set(devRef, sanitizeForFirestore({
                imei,
                productId: pid,
                currentLocationId: saleLocId,
                status: 'in_stock',
                soldInvoiceId: null,
                soldAt: null,
                updatedAt: nowIso,
              }), { merge: true });
            }
          }
        } else if (params.quarantineDefectiveItems) {
          // Route defective refunded items directly into Damage Quarantine atomically (never into sellable POS stock)
          const nowIso = new Date().toISOString();
          const year = new Date().getFullYear();
          let seqCounter = StorageService.getDamageLogs().length + 1;

          for (const pid of distinctProdIds) {
            const pEntry = prodSnaps.get(pid);
            const linesForProd = refundItemsList.filter(r => r.productId === pid);
            const qtyQuarantined = linesForProd.reduce((s, r) => s + r.quantity, 0);
            const returnedImeis = linesForProd.flatMap(r => [r.imei, r.imei2]).filter(Boolean) as string[];

            if (pEntry?.data) {
              const liveProd = pEntry.data;
              const nextQuarantinedStock = (Number(liveProd.quarantinedStock) || 0) + qtyQuarantined;
              const nextQuarantinedImeis = Array.from(
                new Set([...(liveProd.quarantinedImeis || []), ...returnedImeis])
              );

              transaction.update(pEntry.ref, sanitizeForFirestore({
                quarantinedStock: nextQuarantinedStock,
                ...(nextQuarantinedImeis.length > 0 ? { quarantinedImeis: nextQuarantinedImeis } : {}),
                updatedAt: nowIso,
                lastModifiedAt: nowIso,
              }));

              committedProductUpdates.set(pid, {
                ...liveProd,
                id: pid,
                quarantinedStock: nextQuarantinedStock,
                ...(nextQuarantinedImeis.length > 0 ? { quarantinedImeis: nextQuarantinedImeis } : {}),
              });

              for (const line of linesForProd) {
                const dmgId = `dmg-ref-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
                const unitCost = line.unitCost || liveProd.costPrice || 0;
                const dmgLog: DamageLog = {
                  id: dmgId,
                  logNumber: `DMG-${year}-${String(seqCounter++).padStart(4, '0')}`,
                  productId: pid,
                  productName: liveProd.name || line.name,
                  brand: liveProd.brand || '',
                  category: liveProd.category,
                  subCategory: liveProd.subCategory,
                  sku: liveProd.sku || '',
                  barcode: liveProd.barcode || '',
                  serialOrImei: line.imei,
                  imei2: line.imei2,
                  costImpact: Math.round(unitCost * line.quantity),
                  originalSellingPrice: Math.round((line.unitPrice || liveProd.sellingPrice || 0) * line.quantity),
                  quarantinedQuantity: line.quantity,
                  locationId: saleLocId,
                  status: 'Quarantined',
                  phase: 'quarantine',
                  damageReason: 'Customer return defect',
                  reportedAt: nowIso,
                  reportedBy: params.staffName || 'Cashier',
                  quarantineNotes: `Auto-quarantined from Sales Refund #${liveSale.invoiceNumber}. Reason: ${params.reason}${params.notes ? ` — ${params.notes}` : ''}`,
                  isCustomerReturn: true,
                  customerId: liveSale.customerId,
                  customerName: liveSale.customerName,
                  customerPhone: liveSale.customerPhone,
                  originalInvoiceNumber: liveSale.invoiceNumber,
                  sourceRefundSaleId: liveSale.id,
                };
                transaction.set(doc(db, 'damageLogs', dmgId), sanitizeForFirestore(dmgLog));
                committedDamageLogs.push(dmgLog);
              }
            }

            for (const imei of returnedImeis) {
              const devRef = doc(db, 'device_units', imei);
              transaction.set(devRef, sanitizeForFirestore({
                imei,
                productId: pid,
                currentLocationId: saleLocId,
                status: 'quarantined',
                updatedAt: nowIso,
              }), { merge: true });
            }
          }
        }

        // R7: For credit sales, cancel unpaid debt first and only pay out cash/digital up to what the customer actually paid
        const isCreditSale = Boolean(
          liveSale.paymentMethod === 'credit' ||
          liveSale.isCreditSale ||
          liveSale.creditSaleId ||
          liveSale.paymentDetails?.creditSaleId ||
          (creditSnap && creditSnap.exists())
        );
        const liveCreditData = creditSnap && creditSnap.exists() ? (creditSnap.data() as CreditSaleRecord) : undefined;
        const priorCashRefunded = (liveSale.refundHistory || []).reduce(
          (acc, r) => acc + (r.cashPayoutAmount !== undefined ? r.cashPayoutAmount : (isCreditSale ? 0 : (r.totalRefundAmount || 0))),
          0
        );
        const totalCustomerPaidOnCredit = Math.max(
          0,
          Math.round(Number(liveCreditData?.totalPaid ?? liveSale.amountPaid ?? 0)) - priorCashRefunded
        );
        const cashBack = isCreditSale
          ? Math.min(effectiveRefundAmount, totalCustomerPaidOnCredit)
          : effectiveRefundAmount;
        const debtCancel = isCreditSale
          ? Math.max(0, effectiveRefundAmount - cashBack)
          : 0;

        // 5. Write Updated Sale Document
        const totalSoldQty = updatedSaleItems.reduce((sum, item) => sum + item.quantity, 0);
        const totalRefundedQty = updatedSaleItems.reduce((sum, item) => sum + (item.refundedQuantity || 0), 0);
        const isFullyRefunded = totalRefundedQty >= totalSoldQty;
        const nowIso = new Date().toISOString();

        const refundRecord = {
          id: `ref-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
          saleId: liveSale.id,
          invoiceNumber: liveSale.invoiceNumber,
          date: nowIso,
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

        const salePatch = {
          items: updatedSaleItems,
          status: (isFullyRefunded ? 'refunded' : 'partially_refunded') as Sale['status'],
          refundReason: params.reason,
          refundedAt: nowIso,
          refundedBy: params.staffName,
          totalRefundedAmount: currentRefundedSum + effectiveRefundAmount,
          refundHistory: [refundRecord, ...(liveSale.refundHistory || [])],
          syncedAt: nowIso,
        };

        transaction.update(saleRef, sanitizeForFirestore(salePatch));
        committedSaleUpdate = { ...liveSale, id: liveSale.id || params.saleId, ...salePatch };

        // 6. Reverse Customer Spend & Credit Balance + Update creditSales Record (Item M-b & R7)
        if (custRef && custSnap && custSnap.exists() && effectiveRefundAmount > 0) {
          const liveCust = custSnap.data() as Customer;
          const newSpent = Math.max(0, (liveCust.totalSpent || 0) - effectiveRefundAmount);
          const newCreditBal = isCreditSale
            ? Math.max(0, (liveCust.outstandingCreditBalance || 0) - debtCancel)
            : liveCust.outstandingCreditBalance;

          transaction.update(custRef, sanitizeForFirestore({
            totalSpent: newSpent,
            ...(newCreditBal !== undefined ? { outstandingCreditBalance: newCreditBal } : {}),
            updatedAt: nowIso,
          }));
          committedCustomerUpdate = {
            ...liveCust,
            totalSpent: newSpent,
            ...(newCreditBal !== undefined ? { outstandingCreditBalance: newCreditBal } : {}),
          };
        }

        if (creditRef && creditSnap && creditSnap.exists() && effectiveRefundAmount > 0) {
          const liveCredit = creditSnap.data() as CreditSaleRecord;
          const newRemBalance = Math.max(0, (liveCredit.remainingBalance || 0) - debtCancel);
          const newTotalPayable = Math.max(0, (liveCredit.totalPayable || 0) - effectiveRefundAmount);
          const newTotalPaid = Math.max(0, (liveCredit.totalPaid || 0) - cashBack);
          const newStatus = newRemBalance <= 0 ? 'paid' : liveCredit.status;
          transaction.update(creditRef, sanitizeForFirestore({
            remainingBalance: newRemBalance,
            totalPayable: newTotalPayable,
            totalPaid: newTotalPaid,
            status: newStatus,
            updatedAt: nowIso,
          }));
          committedCreditUpdate = {
            ...liveCredit,
            remainingBalance: newRemBalance,
            totalPayable: newTotalPayable,
            totalPaid: newTotalPaid,
            status: newStatus,
          };
        }

        // 7. Record Cash Drawer Outflow ONLY for cashBack actually paid out (R7, R9 & Item 8)
        if (drawerRef && cashBack > 0) {
          const activeSettings = StorageService.getSettings();
          const cashierId = activeSettings.currentStaffId || params.staffName || 'manager';
          const terminalId = StorageService.getTerminalId();
          const txEntry = {
            id: `tx-ref-${refundRecord.id}`,
            timestamp: nowIso,
            type: 'out' as const,
            entryType: 'refund' as const,
            description: `Refund Invoice #${liveSale.invoiceNumber} (${params.reason}) - ${refundItemsList.length} item(s) [Physical Cash Drawer]`,
            amount: cashBack,
            cashierId,
            terminalId,
          };
          const manualOutEntry = {
            reason: txEntry.description,
            amount: cashBack,
            time: nowIso,
            entryType: 'refund' as const,
            cashierId,
            terminalId,
          };
          const localDrawer = StorageService.getCashDrawer();
          const liveDrawer = drawerSnap && drawerSnap.exists() ? (drawerSnap.data() as CashDrawerRecord) : undefined;
          const activeShiftId = liveDrawer?.id || localDrawer.id || `shift-${nowIso.slice(0, 10)}`;

          // Write immutable per-shift drawer entry document (R9)
          const shiftEntryRef = doc(db, 'cashDrawerShifts', activeShiftId, 'entries', txEntry.id);
          transaction.set(shiftEntryRef, sanitizeForFirestore({
            ...txEntry,
            shiftId: activeShiftId,
            locationId: saleLocId,
            updatedAt: nowIso,
          }));

          if (liveDrawer) {
            transaction.update(drawerRef, {
              expectedInDrawer: increment(-cashBack),
              totalCashOut: increment(cashBack),
              cashOutManual: arrayUnion(sanitizeForFirestore(manualOutEntry)),
              transactions: arrayUnion(sanitizeForFirestore(txEntry)),
              syncedAt: nowIso,
            });
            committedDrawerUpdate = {
              ...liveDrawer,
              expectedInDrawer: Math.round((liveDrawer.expectedInDrawer || 0) - cashBack),
              totalCashOut: Math.round((liveDrawer.totalCashOut || 0) + cashBack),
              cashOutManual: [...(liveDrawer.cashOutManual || []), manualOutEntry],
              transactions: [txEntry, ...(liveDrawer.transactions || [])].slice(0, 500),
            };
          } else {
            const openingFloat = Math.round(Number(localDrawer.openingFloat || localDrawer.openingBalance || 0));
            const initializedDrawer: CashDrawerRecord = {
              id: activeShiftId,
              date: localDrawer.date || nowIso.slice(0, 10),
              openedAt: localDrawer.openedAt || nowIso,
              openedBy: localDrawer.openedBy || params.staffName || 'Manager',
              status: 'open',
              openingFloat,
              cashSales: 0,
              cashInManual: [],
              cashOutManual: [manualOutEntry],
              totalCashIn: 0,
              totalCashOut: cashBack,
              expectedInDrawer: Math.max(0, openingFloat - cashBack),
              transactions: [txEntry],
            };
            transaction.set(drawerRef, sanitizeForFirestore({ ...initializedDrawer, syncedAt: nowIso }), { merge: true });
            committedDrawerUpdate = initializedDrawer;
          }
        }

        // 8. Write Append-Only Audit Log
        const auditId = `audit-ref-${refundRecord.id}`;
        const auditRef = doc(db, 'auditLogs', auditId);
        transaction.set(auditRef, sanitizeAuditLogForFirestore({
          id: auditId,
          timestamp: nowIso,
          staffId: params.staffName || 'admin',
          staffName: params.staffName || 'Admin',
          staffRole: 'Manager',
          actionType: 'SALE_REFUNDED',
          category: 'sales',
          severity: 'warning',
          summary: `Refunded ${effectiveRefundAmount.toLocaleString()} Ks for #${liveSale.invoiceNumber} via ${fundingSource === 'cash_drawer' ? 'Daily Cash Drawer' : `Digital Pool [${params.refundMethod}]`}`,
          details: {
            targetId: liveSale.id,
            invoiceNumber: liveSale.invoiceNumber,
            amount: effectiveRefundAmount,
            paymentMethod: params.refundMethod,
            reason: params.reason,
          },
        }));
      });

      // Item 7: Update local caches with triggerSync = false (never call StorageService.processItemRefund again after cloud transaction commits)
      if (committedSaleUpdate) {
        const localSales = StorageService.getSales();
        const idx = localSales.findIndex(s => s.id === (committedSaleUpdate as Sale).id);
        if (idx >= 0) {
          localSales[idx] = committedSaleUpdate;
        } else {
          localSales.unshift(committedSaleUpdate);
        }
        StorageService.saveSales(localSales, false);
      }
      if (committedProductUpdates.size > 0) {
        const localProds = StorageService.getProducts().map(p => committedProductUpdates.get(p.id) || p);
        StorageService.saveProducts(localProds, false);
      }
      if (committedCustomerUpdate) {
        StorageService.saveCustomer(committedCustomerUpdate, false);
      }
      if (committedCreditUpdate) {
        StorageService.saveCreditSale(committedCreditUpdate, false);
      }
      if (committedDrawerUpdate) {
        StorageService.saveCashDrawer(committedDrawerUpdate, false);
      }
      if (committedDamageLogs.length > 0) {
        const existingLogs = StorageService.getDamageLogs();
        const existingIds = new Set(existingLogs.map(l => l.id));
        const merged = [
          ...committedDamageLogs.filter(l => !existingIds.has(l.id)),
          ...existingLogs,
        ];
        StorageService.saveDamageLogs(merged, false);
      }

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
      return { success: true };
    } catch (err: any) {
      console.error('[FirestoreSync] executeAtomicRefundTransaction failed:', err);
      return {
        success: false,
        error: err.message || 'Refund transaction failed due to a cloud validation conflict.',
      };
    }
  }

  /**
   * Executes Cloud-First atomic Damage Quarantine / RMA / Write-Off / B-Stock / Customer Return mutation.
   * Explicitly writes inventory & IMEI fields (stock, quarantinedStock, imeiList, imeiPairs, quarantinedImeis)
   * inside a Firestore runTransaction so R5 generic catalog stripping never wipes quarantine/RMA stock changes.
   */
  public async executeAtomicDamageMutation(params: {
    product?: Product;
    bStockProduct?: Product;
    branchDeltas?: Array<{ productId: string; locationId: string; delta: number; fallbackStock?: number }>;
    deviceUnitUpdates?: Array<{
      imei: string;
      productId: string;
      productName: string;
      locationId: string;
      status: 'in_stock' | 'quarantined' | 'pending_rma' | 'written_off' | 'sold' | 'rma_replaced' | 'rma_refunded';
      soldInvoiceId?: string | null;
    }>;
    damageLog: DamageLog;
    expenseRecord?: ExpenseRecord;
    stockAdjustment?: StockAdjustment;
    auditSummary?: string;
    staffName?: string;
  }): Promise<{ success: boolean; error?: string }> {
    if (!FirebaseAuthService.isAuthenticated() || typeof navigator === 'undefined' || !navigator.onLine) {
      return { success: true };
    }

    try {
      const nowIso = new Date().toISOString();
      await runTransaction(db, async (transaction) => {
        // 1. Read all affected product & branch_inventory docs first (Firestore transaction rule: all reads before writes)
        const mainProdRef = params.product?.id ? doc(db, 'products', params.product.id) : null;
        const mainProdSnap = mainProdRef ? await transaction.get(mainProdRef) : null;

        const branchReads = new Map<string, { ref: any; snap: any; req: { productId: string; locationId: string; delta: number; fallbackStock?: number } }>();
        for (const bd of params.branchDeltas || []) {
          if (!bd.productId || !bd.locationId || bd.delta === 0) continue;
          const key = `${bd.productId}_${bd.locationId}`;
          if (!branchReads.has(key)) {
            const bRef = doc(db, 'branch_inventory', key);
            const bSnap = await transaction.get(bRef);
            branchReads.set(key, { ref: bRef, snap: bSnap, req: { ...bd } });
          } else {
            const prev = branchReads.get(key)!;
            prev.req.delta += bd.delta;
          }
        }

        // 2. Write main product inventory & IMEI fields atomically (bypasses R5 generic catalog strip)
        if (mainProdRef && params.product) {
          const p = params.product;
          const productPayload = sanitizeForFirestore({
            stock: Math.max(0, Number(p.stock) || 0),
            quarantinedStock: Math.max(0, Number(p.quarantinedStock) || 0),
            imeiList: Array.isArray(p.imeiList) ? p.imeiList : [],
            imeiPairs: Array.isArray(p.imeiPairs) ? p.imeiPairs : [],
            quarantinedImeis: Array.isArray(p.quarantinedImeis) ? p.quarantinedImeis : [],
            itemStatus: p.itemStatus || (p.stock > 0 ? 'Available' : 'Quarantined'),
            ...(p.isBStock !== undefined ? { isBStock: p.isBStock } : {}),
            ...(p.bStockDiscountedPrice !== undefined ? { bStockDiscountedPrice: p.bStockDiscountedPrice } : {}),
            ...(p.isBStock ? { sellingPrice: p.sellingPrice, condition: p.condition } : {}),
            updatedAt: nowIso,
            lastModifiedAt: nowIso,
            syncedAt: nowIso,
          });
          if (mainProdSnap?.exists()) {
            transaction.update(mainProdRef, productPayload);
          } else {
            transaction.set(mainProdRef, sanitizeForFirestore({ ...p, ...productPayload, archived: false }), { merge: true });
          }
        }

        // 3. Create dedicated split B-Stock SKU product if created
        if (params.bStockProduct?.id) {
          const bProdRef = doc(db, 'products', params.bStockProduct.id);
          transaction.set(
            bProdRef,
            sanitizeForFirestore({
              ...params.bStockProduct,
              archived: false,
              updatedAt: nowIso,
              syncedAt: nowIso,
            }),
            { merge: true }
          );
        }

        // 4. Write branch_inventory deltas atomically
        for (const [key, entry] of branchReads.entries()) {
          const liveB = entry.snap.exists() ? (entry.snap.data() as BranchInventory) : undefined;
          const curOnHand = liveB?.onHandStock ?? entry.req.fallbackStock ?? 0;
          const curReserved = liveB?.reservedStock ?? 0;
          const nextOnHand = Math.max(0, curOnHand + entry.req.delta);
          transaction.set(
            entry.ref,
            sanitizeForFirestore({
              id: key,
              productId: entry.req.productId,
              locationId: entry.req.locationId,
              onHandStock: nextOnHand,
              reservedStock: curReserved,
              availableStock: Math.max(0, nextOnHand - curReserved),
              updatedAt: nowIso,
            }),
            { merge: true }
          );
        }

        // 5. Write device_units status updates
        for (const du of params.deviceUnitUpdates || []) {
          const cleanImei = String(du.imei || '').trim();
          if (!cleanImei) continue;
          transaction.set(
            doc(db, 'device_units', cleanImei),
            sanitizeForFirestore({
              imei: cleanImei,
              productId: du.productId,
              productName: du.productName,
              currentLocationId: du.locationId,
              status: du.status,
              ...(du.soldInvoiceId !== undefined ? { soldInvoiceId: du.soldInvoiceId } : {}),
              updatedAt: nowIso,
            }),
            { merge: true }
          );
        }

        // 6. Write DamageLog document
        if (params.damageLog?.id) {
          transaction.set(
            doc(db, 'damageLogs', params.damageLog.id),
            sanitizeForFirestore({ ...params.damageLog, syncedAt: nowIso }),
            { merge: true }
          );
        }

        // 7. Write Scrap Expense record if Write-Off
        if (params.expenseRecord?.id) {
          transaction.set(
            doc(db, 'expenses', params.expenseRecord.id),
            sanitizeForFirestore({ ...params.expenseRecord, syncedAt: nowIso }),
            { merge: true }
          );
        }

        // 8. Write StockAdjustment if present
        if (params.stockAdjustment?.id) {
          transaction.set(
            doc(db, 'stockAdjustments', params.stockAdjustment.id),
            sanitizeForFirestore({ ...params.stockAdjustment, syncedAt: nowIso }),
            { merge: true }
          );
        }

        // 9. Append-only Audit Log
        if (params.auditSummary) {
          const auditId = `audit-dmg-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
          transaction.set(
            doc(db, 'auditLogs', auditId),
            sanitizeAuditLogForFirestore({
              id: auditId,
              timestamp: nowIso,
              staffId: params.staffName || 'manager',
              staffName: params.staffName || 'Manager',
              staffRole: 'Manager',
              actionType: params.damageLog.phase === 'quarantine' ? 'DAMAGE_QUARANTINED' : 'DAMAGE_RESOLVED',
              category: 'inventory',
              severity: params.damageLog.status === 'Written-Off' ? 'danger' : 'warning',
              summary: params.auditSummary,
              details: {
                targetId: params.damageLog.id,
                targetName: params.damageLog.productName,
                amount: params.damageLog.costImpact,
              },
            })
          );
        }
      });

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
      return { success: true };
    } catch (err: any) {
      console.error('[FirestoreSync] executeAtomicDamageMutation failed:', err);
      return { success: false, error: err?.message || 'Failed to sync damage quarantine changes to cloud.' };
    }
  }

  // ==========================================
  // ATOMIC STOCK TRANSFERS (CLOUD-FIRST 3-WAY HANDSHAKE STATE MACHINE)
  // ==========================================

  /**
   * Executes Cloud-First atomic Transfer Request:
   * - Enforces idempotency on transfer.id (retrying the same sticky ID never double-reserves stock)
   * - Groups duplicate productId rows before reading origin branch_inventory + product fallback
   * - Blocks request if origin branch lacks available stock (never skips validation on missing branch doc)
   * - Atomically increments origin reservedStock, creates stock_transfers/{id}, writes auditLogs
   * - Mirrors committed state to localStorage with triggerSync = false
   */
  public async executeAtomicTransferRequest(
    transfer: StockTransfer
  ): Promise<{ success: boolean; error?: string; transfer?: StockTransfer }> {
    if (!FirebaseAuthService.isAuthenticated()) {
      return {
        success: false,
        error: 'Cloud authentication is required to create a stock transfer request. Please sign in and try again.',
      };
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        success: false,
        error: 'Internet connection is required to reserve branch stock in Cloud. Please reconnect and try again.',
      };
    }
    if (!transfer?.id) {
      return { success: false, error: 'Invalid transfer ID.' };
    }
    if (!transfer.fromLocationId || !transfer.toLocationId || transfer.fromLocationId === transfer.toLocationId) {
      return { success: false, error: 'Origin and Destination locations must be different.' };
    }
    if (!Array.isArray(transfer.items) || transfer.items.length === 0) {
      return { success: false, error: 'Please add at least one product to transfer.' };
    }

    // Group items by productId so duplicate lines never overwrite each other
    const groupedMap = new Map<string, { productId: string; productName: string; totalRequestedQty: number }>();
    for (const item of transfer.items) {
      const qty = Math.floor(Number(item.requestedQty) || 0);
      if (!item.productId || qty <= 0) {
        return { success: false, error: `Invalid requested quantity for "${item.productName || item.productId}".` };
      }
      const existing = groupedMap.get(item.productId);
      if (existing) {
        existing.totalRequestedQty += qty;
      } else {
        groupedMap.set(item.productId, {
          productId: item.productId,
          productName: item.productName || item.productId,
          totalRequestedQty: qty,
        });
      }
    }
    const groups = Array.from(groupedMap.values());
    const locations = StorageService.getLocations();
    const primaryLocId = locations.find(l => l.isDefault)?.id || locations[0]?.id || 'loc_main_default';
    const nowIso = new Date().toISOString();

    try {
      const committedBranches: BranchInventory[] = [];
      let committedTransfer: StockTransfer = {
        ...transfer,
        status: 'requested',
        totalRequestedQty: groups.reduce((s, g) => s + g.totalRequestedQty, 0),
        totalDispatchedQty: 0,
        totalReceivedQty: 0,
        updatedAt: nowIso,
      };
      let wasAlreadyCreated = false;

      await runTransaction(db, async (transaction) => {
        // PHASE 1: ALL READS FIRST
        const trfRef = doc(db, 'stock_transfers', transfer.id);
        const trfSnap = await transaction.get(trfRef);

        if (trfSnap.exists()) {
          wasAlreadyCreated = true;
          committedTransfer = trfSnap.data() as StockTransfer;
          return;
        }

        const readRows: Array<{
          group: { productId: string; productName: string; totalRequestedQty: number };
          branchRef: any;
          branchSnap: any;
          prodSnap: any;
        }> = [];

        for (const group of groups) {
          const branchRef = doc(db, 'branch_inventory', `${group.productId}_${transfer.fromLocationId}`);
          const prodRef = doc(db, 'products', group.productId);
          const [branchSnap, prodSnap] = await Promise.all([
            transaction.get(branchRef),
            transaction.get(prodRef),
          ]);
          readRows.push({ group, branchRef, branchSnap, prodSnap });
        }

        // PHASE 2: VALIDATE LIVE ORIGIN AVAILABILITY
        committedBranches.length = 0;
        const branchWrites: Array<{ ref: any; payload: BranchInventory }> = [];

        for (const { group, branchRef, branchSnap, prodSnap } of readRows) {
          const bData = branchSnap.exists() ? (branchSnap.data() as BranchInventory) : undefined;
          const pData = prodSnap.exists() ? (prodSnap.data() as Product) : undefined;

          // Only fall back to legacy global product.stock if origin is the default/primary store and has no branch_inventory doc yet
          const currentOnHand = bData
            ? Number(bData.onHandStock) || 0
            : transfer.fromLocationId === primaryLocId && pData
              ? Number(pData.stock) || 0
              : 0;
          const currentReserved = bData ? Number(bData.reservedStock) || 0 : 0;
          const currentAvail = Math.max(0, currentOnHand - currentReserved);

          if (currentAvail < group.totalRequestedQty) {
            throw new Error(
              `Transfer Request Conflict: "${group.productName}" only has ${currentAvail} available unit(s) at ${transfer.fromLocationName} (requested ${group.totalRequestedQty}).`
            );
          }

          const newReserved = currentReserved + group.totalRequestedQty;
          const nextBranch: BranchInventory = {
            id: `${group.productId}_${transfer.fromLocationId}`,
            productId: group.productId,
            locationId: transfer.fromLocationId,
            onHandStock: currentOnHand,
            reservedStock: newReserved,
            availableStock: Math.max(0, currentOnHand - newReserved),
            minThreshold: bData?.minThreshold ?? pData?.minStockAlert ?? 2,
            localSellingPrice: bData?.localSellingPrice ?? pData?.sellingPrice,
            updatedAt: nowIso,
          };

          branchWrites.push({ ref: branchRef, payload: nextBranch });
          committedBranches.push(nextBranch);
        }

        // PHASE 3: ALL WRITES
        for (const bw of branchWrites) {
          transaction.set(bw.ref, sanitizeForFirestore(bw.payload), { merge: true });
        }

        transaction.set(
          trfRef,
          sanitizeForFirestore({
            ...committedTransfer,
            syncedAt: nowIso,
          })
        );

        const auditId = `audit-trf-req-${transfer.id}-${Date.now()}`;
        transaction.set(
          doc(db, 'auditLogs', auditId),
          sanitizeAuditLogForFirestore({
            id: auditId,
            timestamp: nowIso,
            staffId: transfer.requestedBy?.staffId || 'staff',
            staffName: transfer.requestedBy?.name || 'Authorized Staff',
            staffRole: 'Inventory_Staff',
            actionType: 'STOCK_TRANSFER_REQUESTED',
            category: 'inventory',
            severity: 'info',
            summary: `Atomically requested transfer ${committedTransfer.transferNumber} (${committedTransfer.totalRequestedQty} units: ${committedTransfer.fromLocationName} → ${committedTransfer.toLocationName})`,
            details: {
              targetId: committedTransfer.id,
              targetName: committedTransfer.transferNumber,
              quantityChange: committedTransfer.totalRequestedQty,
            },
            syncedAt: nowIso,
          })
        );
      });

      // PHASE 4: MIRROR COMMITTED CLOUD STATE LOCALLY (triggerSync = false)
      if (!wasAlreadyCreated) {
        for (const b of committedBranches) {
          StorageService.saveBranchInventory(b, false);
        }
      }
      StorageService.saveStockTransfer(committedTransfer, false);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('mobileshop_data_updated', {
            detail: { key: STORAGE_KEYS.STOCK_TRANSFERS, timestamp: Date.now() },
          })
        );
      }

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
      return { success: true, transfer: committedTransfer };
    } catch (err: any) {
      console.error('[FirestoreSync] executeAtomicTransferRequest error:', err);
      return { success: false, error: err?.message || 'Failed to create stock transfer request in Cloud.' };
    }
  }

  /**
   * Executes Cloud-First atomic Transfer Approval:
   * Verifies live Cloud status is 'requested' before transitioning to 'approved'.
   */
  public async executeAtomicTransferApprove(
    transferId: string,
    staff: { staffId: string; name: string }
  ): Promise<{ success: boolean; error?: string; transfer?: StockTransfer }> {
    if (!FirebaseAuthService.isAuthenticated()) {
      return {
        success: false,
        error: 'Cloud authentication is required to approve stock transfers.',
      };
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        success: false,
        error: 'Internet connection is required to approve stock transfers in Cloud.',
      };
    }

    const nowIso = new Date().toISOString();
    try {
      let committedTransfer: StockTransfer | undefined;

      await runTransaction(db, async (transaction) => {
        const trfRef = doc(db, 'stock_transfers', transferId);
        const trfSnap = await transaction.get(trfRef);
        if (!trfSnap.exists()) {
          throw new Error('Transfer record not found in Cloud.');
        }

        const live = trfSnap.data() as StockTransfer;
        if (live.status !== 'requested') {
          throw new Error(
            `Cannot approve ${live.transferNumber}: current Cloud status is "${live.status}" (must be "requested").`
          );
        }

        const updated: StockTransfer = {
          ...live,
          status: 'approved',
          approvedBy: { ...staff, date: nowIso },
          updatedAt: nowIso,
        };
        committedTransfer = updated;

        transaction.set(
          trfRef,
          sanitizeForFirestore({
            ...updated,
            syncedAt: nowIso,
          }),
          { merge: true }
        );

        const auditId = `audit-trf-app-${transferId}-${Date.now()}`;
        transaction.set(
          doc(db, 'auditLogs', auditId),
          sanitizeAuditLogForFirestore({
            id: auditId,
            timestamp: nowIso,
            staffId: staff.staffId || 'staff',
            staffName: staff.name || 'Store Manager',
            staffRole: 'Manager',
            actionType: 'STOCK_TRANSFER_APPROVED',
            category: 'inventory',
            severity: 'info',
            summary: `Approved transfer ${updated.transferNumber} (${updated.fromLocationName} → ${updated.toLocationName})`,
            details: {
              targetId: updated.id,
              targetName: updated.transferNumber,
            },
            syncedAt: nowIso,
          })
        );
      });

      if (committedTransfer) {
        StorageService.saveStockTransfer(committedTransfer, false);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('mobileshop_data_updated', {
              detail: { key: STORAGE_KEYS.STOCK_TRANSFERS, timestamp: Date.now() },
            })
          );
        }
      }

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
      return { success: true, transfer: committedTransfer };
    } catch (err: any) {
      console.error('[FirestoreSync] executeAtomicTransferApprove error:', err);
      return { success: false, error: err?.message || 'Failed to approve transfer in Cloud.' };
    }
  }

  /**
   * Executes Cloud-First atomic Transfer Dispatch:
   * - Reads live stock_transfers/{id} first and requires status in ('requested', 'approved')
   * - Uses liveTransfer as source of truth for locations & requestedQty; enforces 0 <= dispatchedQty <= requestedQty and totalDispatchedQty > 0
   * - Verifies origin onHandStock >= groupedDispatchedQty and validates every IMEI in device_units (not sold/in_transit/quarantined, matching product & origin location)
   * - Atomically decrements origin onHandStock, releases reservedStock, marks device_units 'in_transit', updates transfer to 'dispatched', writes auditLogs
   */
  public async executeAtomicTransferDispatch(
    transferId: string,
    staff: { staffId: string; name: string },
    dispatchDetails: Array<{ productId: string; dispatchedQty: number; imeiList?: string[] }>
  ): Promise<{ success: boolean; error?: string; transfer?: StockTransfer }> {
    if (!FirebaseAuthService.isAuthenticated()) {
      return {
        success: false,
        error: 'Cloud authentication is required to dispatch stock transfers.',
      };
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        success: false,
        error: 'Internet connection is required to dispatch goods and lock in-transit stock in Cloud.',
      };
    }

    const locations = StorageService.getLocations();
    const primaryLocId = locations.find(l => l.isDefault)?.id || locations[0]?.id || 'loc_main_default';
    const nowIso = new Date().toISOString();

    try {
      const committedBranches: BranchInventory[] = [];
      const committedProducts: Product[] = [];
      let committedTransfer: StockTransfer | undefined;

      await runTransaction(db, async (transaction) => {
        // PHASE 1: ALL READS FIRST
        const trfRef = doc(db, 'stock_transfers', transferId);
        const trfSnap = await transaction.get(trfRef);
        if (!trfSnap.exists()) {
          throw new Error('Transfer record not found in Cloud.');
        }

        const liveTransfer = trfSnap.data() as StockTransfer;
        if (liveTransfer.status !== 'requested' && liveTransfer.status !== 'approved') {
          throw new Error(
            `Cannot dispatch ${liveTransfer.transferNumber}: current Cloud status is "${liveTransfer.status}". Duplicate or out-of-order dispatch blocked.`
          );
        }

        // Build authoritative dispatched items validated against liveTransfer.items
        const seenImeis = new Set<string>();
        const updatedItems = liveTransfer.items.map(liveItem => {
          const match = dispatchDetails.find(d => d.productId === liveItem.productId);
          const requestedQty = Math.max(0, Number(liveItem.requestedQty) || 0);
          const rawDispatched = match !== undefined ? Math.floor(Number(match.dispatchedQty) || 0) : requestedQty;
          if (rawDispatched < 0 || rawDispatched > requestedQty) {
            throw new Error(
              `Invalid dispatched quantity (${rawDispatched}) for "${liveItem.productName}". Must be between 0 and requested quantity (${requestedQty}).`
            );
          }

          const cleanImeis = Array.from(
            new Set((match?.imeiList || []).map(im => String(im || '').trim()).filter(Boolean))
          );
          if (cleanImeis.length > 0 && cleanImeis.length !== rawDispatched) {
            throw new Error(
              `IMEI count (${cleanImeis.length}) must match dispatched quantity (${rawDispatched}) for "${liveItem.productName}".`
            );
          }
          for (const imei of cleanImeis) {
            if (seenImeis.has(imei)) {
              throw new Error(`Duplicate IMEI "${imei}" selected across items in transfer ${liveTransfer.transferNumber}.`);
            }
            seenImeis.add(imei);
          }

          return {
            ...liveItem,
            dispatchedQty: rawDispatched,
            imeiList: cleanImeis,
          };
        });

        const totalDispatchedQty = updatedItems.reduce((s, i) => s + i.dispatchedQty, 0);
        if (totalDispatchedQty <= 0) {
          throw new Error(
            'Total dispatched quantity must be at least 1 unit. Use "Reject" if no items can be dispatched.'
          );
        }

        // Group by productId for atomic branch_inventory reads/writes
        const groupedMap = new Map<
          string,
          { productId: string; productName: string; totalRequestedQty: number; totalDispatchedQty: number; imeis: string[] }
        >();
        for (const item of updatedItems) {
          const existing = groupedMap.get(item.productId);
          if (existing) {
            existing.totalRequestedQty += item.requestedQty;
            existing.totalDispatchedQty += item.dispatchedQty;
            existing.imeis.push(...(item.imeiList || []));
          } else {
            groupedMap.set(item.productId, {
              productId: item.productId,
              productName: item.productName,
              totalRequestedQty: item.requestedQty,
              totalDispatchedQty: item.dispatchedQty,
              imeis: [...(item.imeiList || [])],
            });
          }
        }
        const groups = Array.from(groupedMap.values());

        const branchReads: Array<{
          group: { productId: string; productName: string; totalRequestedQty: number; totalDispatchedQty: number; imeis: string[] };
          branchRef: any;
          branchSnap: any;
          prodRef: any;
          prodSnap: any;
        }> = [];
        for (const group of groups) {
          const branchRef = doc(db, 'branch_inventory', `${group.productId}_${liveTransfer.fromLocationId}`);
          const prodRef = doc(db, 'products', group.productId);
          const [branchSnap, prodSnap] = await Promise.all([
            transaction.get(branchRef),
            transaction.get(prodRef),
          ]);
          branchReads.push({ group, branchRef, branchSnap, prodRef, prodSnap });
        }

        const deviceReads = new Map<string, { ref: any; snap: any; productId: string }>();
        for (const group of groups) {
          for (const imei of group.imeis) {
            const devRef = doc(db, 'device_units', imei);
            const devSnap = await transaction.get(devRef);
            deviceReads.set(imei, { ref: devRef, snap: devSnap, productId: group.productId });
          }
        }

        // PHASE 2: VALIDATE LIVE ORIGIN STOCK & IMEI OWNERSHIP
        for (const [imei, { snap, productId }] of deviceReads.entries()) {
          if (snap.exists()) {
            const u = snap.data() as any;
            const status = String(u?.status || '');
            if (status === 'sold' || status === 'in_transit' || status === 'quarantined') {
              throw new Error(
                `Cannot dispatch IMEI "${imei}": current Cloud status is "${status}".`
              );
            }
            if (u?.productId && u.productId !== productId) {
              throw new Error(
                `Cannot dispatch IMEI "${imei}": it belongs to a different product in Cloud inventory.`
              );
            }
            const unitLoc = u?.currentLocationId || u?.locationId;
            if (unitLoc && unitLoc !== liveTransfer.fromLocationId) {
              throw new Error(
                `Cannot dispatch IMEI "${imei}" from ${liveTransfer.fromLocationName}: it is currently located at another branch (${u?.locationName || unitLoc}).`
              );
            }
          }
        }

        committedBranches.length = 0;
        committedProducts.length = 0;
        const branchWrites: Array<{ ref: any; payload: BranchInventory }> = [];
        const productPairWrites: Array<{ prodRef: any; imeiPairs: ImeiPair[] }> = [];

        for (const { group, branchRef, branchSnap, prodRef, prodSnap } of branchReads) {
          const bData = branchSnap.exists() ? (branchSnap.data() as BranchInventory) : undefined;
          const pData = prodSnap.exists() ? (prodSnap.data() as Product) : undefined;

          const currentOnHand = bData
            ? Number(bData.onHandStock) || 0
            : liveTransfer.fromLocationId === primaryLocId && pData
              ? Number(pData.stock) || 0
              : 0;
          const currentReserved = bData ? Number(bData.reservedStock) || 0 : 0;

          if (currentOnHand < group.totalDispatchedQty) {
            throw new Error(
              `Dispatch Conflict: "${group.productName}" only has ${currentOnHand} on-hand unit(s) at ${liveTransfer.fromLocationName}, cannot dispatch ${group.totalDispatchedQty}.`
            );
          }

          // Validate & lock dispatched IMEIs on products/{id}.imeiPairs so POS & other dispatches cannot pick them
          if (group.imeis.length > 0 && pData && Array.isArray(pData.imeiPairs) && pData.imeiPairs.length > 0) {
            const dispSet = new Set(group.imeis.map(im => String(im).trim()));
            for (const pair of pData.imeiPairs) {
              const matchesDisp =
                dispSet.has(String(pair?.imei1 || '').trim()) ||
                (pair?.imei2 && dispSet.has(String(pair.imei2).trim()));
              if (!matchesDisp) continue;
              if (
                pair.status === 'In Transit' ||
                pair.status === 'Quarantined' ||
                pair.status === 'Pending RMA' ||
                pair.status === 'Written-Off' ||
                pair.status === 'Sold'
              ) {
                throw new Error(
                  `Cannot dispatch IMEI "${pair.imei1}": unit is currently "${pair.status}" in catalog.`
                );
              }
              if (pair.locationId && pair.locationId !== liveTransfer.fromLocationId) {
                throw new Error(
                  `Cannot dispatch IMEI "${pair.imei1}" from ${liveTransfer.fromLocationName}: it is currently assigned to ${pair.locationName || pair.locationId}.`
                );
              }
            }

            const nextImeiPairs: ImeiPair[] = pData.imeiPairs.map(pair => {
              const matchesDisp =
                dispSet.has(String(pair?.imei1 || '').trim()) ||
                (pair?.imei2 && dispSet.has(String(pair.imei2).trim()));
              return matchesDisp
                ? {
                    ...pair,
                    status: 'In Transit' as const,
                    activeTransferId: liveTransfer.id,
                  }
                : pair;
            });
            productPairWrites.push({ prodRef, imeiPairs: nextImeiPairs });
            committedProducts.push({
              ...pData,
              imeiPairs: nextImeiPairs,
              updatedAt: nowIso,
            });
          }

          const newOnHand = currentOnHand - group.totalDispatchedQty;
          const newReserved = Math.max(0, currentReserved - group.totalRequestedQty);
          const nextBranch: BranchInventory = {
            id: `${group.productId}_${liveTransfer.fromLocationId}`,
            productId: group.productId,
            locationId: liveTransfer.fromLocationId,
            onHandStock: newOnHand,
            reservedStock: newReserved,
            availableStock: Math.max(0, newOnHand - newReserved),
            minThreshold: bData?.minThreshold ?? pData?.minStockAlert ?? 2,
            localSellingPrice: bData?.localSellingPrice ?? pData?.sellingPrice,
            updatedAt: nowIso,
          };

          branchWrites.push({ ref: branchRef, payload: nextBranch });
          committedBranches.push(nextBranch);
        }

        const updatedTransfer: StockTransfer = {
          ...liveTransfer,
          status: 'dispatched',
          items: updatedItems,
          totalDispatchedQty,
          dispatchedBy: { ...staff, date: nowIso },
          dispatchedAt: nowIso,
          updatedAt: nowIso,
        };
        committedTransfer = updatedTransfer;

        // PHASE 3: ALL WRITES
        for (const bw of branchWrites) {
          transaction.set(bw.ref, sanitizeForFirestore(bw.payload), { merge: true });
        }

        for (const pw of productPairWrites) {
          transaction.update(
            pw.prodRef,
            sanitizeForFirestore({
              imeiPairs: pw.imeiPairs,
              updatedAt: nowIso,
              syncedAt: nowIso,
            })
          );
        }

        for (const [imei, { ref, productId }] of deviceReads.entries()) {
          transaction.set(
            ref,
            sanitizeForFirestore({
              imei,
              productId,
              currentLocationId: liveTransfer.fromLocationId,
              locationId: liveTransfer.fromLocationId,
              locationName: liveTransfer.fromLocationName,
              status: 'in_transit',
              activeTransferId: liveTransfer.id,
              updatedAt: nowIso,
            }),
            { merge: true }
          );
        }

        transaction.set(
          trfRef,
          sanitizeForFirestore({
            ...updatedTransfer,
            syncedAt: nowIso,
          }),
          { merge: true }
        );

        const auditId = `audit-trf-disp-${transferId}-${Date.now()}`;
        transaction.set(
          doc(db, 'auditLogs', auditId),
          sanitizeAuditLogForFirestore({
            id: auditId,
            timestamp: nowIso,
            staffId: staff.staffId || 'staff',
            staffName: staff.name || 'Warehouse Dispatcher',
            staffRole: 'Inventory_Staff',
            actionType: 'STOCK_TRANSFER_DISPATCHED',
            category: 'inventory',
            severity: 'info',
            summary: `Atomically dispatched transfer ${updatedTransfer.transferNumber} (${totalDispatchedQty} unit(s) from ${updatedTransfer.fromLocationName} → ${updatedTransfer.toLocationName})`,
            details: {
              targetId: updatedTransfer.id,
              targetName: updatedTransfer.transferNumber,
              quantityChange: -totalDispatchedQty,
            },
            syncedAt: nowIso,
          })
        );
      });

      // PHASE 4: MIRROR COMMITTED STATE LOCALLY (triggerSync = false)
      for (const b of committedBranches) {
        StorageService.saveBranchInventory(b, false);
      }
      if (committedProducts.length > 0) {
        const localProds = [...StorageService.getProducts()];
        for (const cp of committedProducts) {
          const idx = localProds.findIndex(p => p.id === cp.id);
          if (idx >= 0) localProds[idx] = cp;
        }
        StorageService.saveProducts(localProds, false);
      }
      if (committedTransfer) {
        StorageService.saveStockTransfer(committedTransfer, false);
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('mobileshop_data_updated', {
            detail: { key: STORAGE_KEYS.STOCK_TRANSFERS, timestamp: Date.now() },
          })
        );
      }

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
      return { success: true, transfer: committedTransfer };
    } catch (err: any) {
      console.error('[FirestoreSync] executeAtomicTransferDispatch error:', err);
      return { success: false, error: err?.message || 'Failed to dispatch stock transfer in Cloud.' };
    }
  }

  /**
   * Executes Cloud-First atomic Transfer Receive:
   * - Reads live stock_transfers/{id} first and REQUIRES live status === 'dispatched' (strictly blocks duplicate receive!)
   * - Validates receivedQty (0 <= receivedQty <= liveItem.dispatchedQty) and verifiedImeis strictly as a subset of dispatched imeiList
   * - Increments destination branch_inventory onHandStock & relocates verified device_units to 'in_stock' at destination
   * - For any transit discrepancy: atomically decrements Cloud products/{id}.stock via FieldValue.increment(-discQty),
   *   increments quarantinedStock, quarantines missing IMEIs & device_units, and creates ALL DamageLog records inside the same transaction
   * - Mirrors committed state locally with triggerSync = false
   */
  public async executeAtomicTransferReceive(
    transferId: string,
    staff: { staffId: string; name: string },
    receivedDetails: Array<{ productId: string; receivedQty: number; verifiedImeis?: string[] }>,
    discrepancyReason?: string
  ): Promise<{ success: boolean; error?: string; transfer?: StockTransfer; damageLogsCreated?: DamageLog[] }> {
    if (!FirebaseAuthService.isAuthenticated()) {
      return {
        success: false,
        error: 'Cloud authentication is required to receive stock transfers.',
      };
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        success: false,
        error: 'Internet connection is required to receive goods and credit destination branch stock in Cloud.',
      };
    }

    const nowIso = new Date().toISOString();

    try {
      const committedBranches: BranchInventory[] = [];
      const committedProducts: Product[] = [];
      const committedDamageLogs: DamageLog[] = [];
      let committedTransfer: StockTransfer | undefined;

      await runTransaction(db, async (transaction) => {
        // PHASE 1: ALL READS FIRST
        const trfRef = doc(db, 'stock_transfers', transferId);
        const trfSnap = await transaction.get(trfRef);
        if (!trfSnap.exists()) {
          throw new Error('Transfer record not found in Cloud.');
        }

        const liveTransfer = trfSnap.data() as StockTransfer;
        if (liveTransfer.status === 'received') {
          throw new Error(
            `Transfer ${liveTransfer.transferNumber} has already been received in Cloud. Duplicate receipt blocked.`
          );
        }
        if (liveTransfer.status !== 'dispatched') {
          throw new Error(
            `Cannot receive ${liveTransfer.transferNumber}: current Cloud status is "${liveTransfer.status}" (must be "dispatched").`
          );
        }

        // Validate received quantities and verified IMEIs strictly against liveTransfer.items
        const updatedItems = liveTransfer.items.map(liveItem => {
          const dispatchedQty = Math.max(0, Number(liveItem.dispatchedQty) || 0);
          const match = receivedDetails.find(r => r.productId === liveItem.productId);
          const rawReceived = match !== undefined ? Math.floor(Number(match.receivedQty)) : dispatchedQty;
          if (Number.isNaN(rawReceived) || rawReceived < 0 || rawReceived > dispatchedQty) {
            throw new Error(
              `Invalid received quantity (${rawReceived}) for "${liveItem.productName}". Must be between 0 and dispatched quantity (${dispatchedQty}).`
            );
          }

          const dispatchedImeis = Array.from(
            new Set((liveItem.imeiList || []).map(im => String(im || '').trim()).filter(Boolean))
          );
          let receivedImeiList: string[] = [];
          if (dispatchedImeis.length > 0) {
            const dispatchedSet = new Set(dispatchedImeis);
            if (match?.verifiedImeis !== undefined) {
              const cleaned = Array.from(
                new Set(match.verifiedImeis.map(im => String(im || '').trim()).filter(im => dispatchedSet.has(im)))
              );
              if (cleaned.length !== rawReceived) {
                throw new Error(
                  `Verified IMEI count (${cleaned.length}) must match actual received count (${rawReceived}) for "${liveItem.productName}".`
                );
              }
              receivedImeiList = cleaned;
            } else {
              receivedImeiList = dispatchedImeis.slice(0, rawReceived);
            }
          }

          const discrepancyQty = Math.max(0, dispatchedQty - rawReceived);
          return {
            ...liveItem,
            receivedQty: rawReceived,
            receivedImeiList,
            discrepancyQty,
          };
        });

        // Group by productId for atomic reads/writes
        const groupedMap = new Map<
          string,
          {
            productId: string;
            productName: string;
            brand: string;
            sku: string;
            totalReceivedQty: number;
            totalDiscrepancyQty: number;
            receivedImeis: string[];
            missingImeis: string[];
          }
        >();

        for (const item of updatedItems) {
          const dispatchedImeis = (item.imeiList || []).map(im => String(im || '').trim()).filter(Boolean);
          const receivedSet = new Set(item.receivedImeiList || []);
          const missingImeis = dispatchedImeis.filter(im => !receivedSet.has(im));

          const existing = groupedMap.get(item.productId);
          if (existing) {
            existing.totalReceivedQty += item.receivedQty;
            existing.totalDiscrepancyQty += item.discrepancyQty || 0;
            existing.receivedImeis.push(...(item.receivedImeiList || []));
            existing.missingImeis.push(...missingImeis);
          } else {
            groupedMap.set(item.productId, {
              productId: item.productId,
              productName: item.productName,
              brand: item.brand,
              sku: item.sku,
              totalReceivedQty: item.receivedQty,
              totalDiscrepancyQty: item.discrepancyQty || 0,
              receivedImeis: [...(item.receivedImeiList || [])],
              missingImeis,
            });
          }
        }
        const groups = Array.from(groupedMap.values());

        const readRows: Array<{
          group: {
            productId: string;
            productName: string;
            brand: string;
            sku: string;
            totalReceivedQty: number;
            totalDiscrepancyQty: number;
            receivedImeis: string[];
            missingImeis: string[];
          };
          branchRef: any;
          branchSnap: any;
          prodRef: any;
          prodSnap: any;
        }> = [];

        for (const group of groups) {
          const branchRef = doc(db, 'branch_inventory', `${group.productId}_${liveTransfer.toLocationId}`);
          const prodRef = doc(db, 'products', group.productId);
          const [branchSnap, prodSnap] = await Promise.all([
            transaction.get(branchRef),
            transaction.get(prodRef),
          ]);
          readRows.push({ group, branchRef, branchSnap, prodRef, prodSnap });
        }

        // PHASE 2: COMPUTE ALL WRITES (Clear buffers in case of transaction retry)
        committedBranches.length = 0;
        committedProducts.length = 0;
        committedDamageLogs.length = 0;

        const branchWrites: Array<{ ref: any; payload: BranchInventory }> = [];
        const productQuarantineWrites: Array<{
          prodRef: any;
          deductStockQty: number;
          payload: Record<string, any>;
        }> = [];

        for (const { group, branchRef, branchSnap, prodRef, prodSnap } of readRows) {
          const bData = branchSnap.exists() ? (branchSnap.data() as BranchInventory) : undefined;
          const pData = prodSnap.exists() ? (prodSnap.data() as Product) : undefined;

          const currentOnHand = bData ? Number(bData.onHandStock) || 0 : 0;
          const currentReserved = bData ? Number(bData.reservedStock) || 0 : 0;
          const newOnHand = currentOnHand + group.totalReceivedQty;

          const nextBranch: BranchInventory = {
            id: `${group.productId}_${liveTransfer.toLocationId}`,
            productId: group.productId,
            locationId: liveTransfer.toLocationId,
            onHandStock: newOnHand,
            reservedStock: currentReserved,
            availableStock: Math.max(0, newOnHand - currentReserved),
            minThreshold: bData?.minThreshold ?? pData?.minStockAlert ?? 2,
            localSellingPrice: bData?.localSellingPrice ?? pData?.sellingPrice,
            updatedAt: nowIso,
          };
          branchWrites.push({ ref: branchRef, payload: nextBranch });
          committedBranches.push(nextBranch);

          const receivedSet = new Set(group.receivedImeis.map(im => String(im).trim()));
          const missingSet = new Set(group.missingImeis.map(im => String(im).trim()));

          if (group.totalDiscrepancyQty > 0) {
            const discQty = group.totalDiscrepancyQty;
            let specificTransitCostImpact = (Number(pData?.costPrice) || 0) * discQty;
            let firstMissingImei2: string | undefined;

            if (pData) {
              const liveStock = Number(pData.stock) || 0;
              const deductStockQty = Math.min(liveStock, discQty);
              const nextQuarantinedStock = (Number(pData.quarantinedStock) || 0) + discQty;
              const nextImeiList = (pData.imeiList || []).filter(im => !missingSet.has(String(im).trim()));
              const qImeiSet = new Set<string>(pData.quarantinedImeis || []);
              group.missingImeis.forEach(im => qImeiSet.add(im));
              const nextQuarantinedImeis = Array.from(qImeiSet);

              if (Array.isArray(pData.imeiPairs) && pData.imeiPairs.length > 0 && missingSet.size > 0) {
                const matchedMissingPairs = pData.imeiPairs.filter(pair => {
                  const im1 = String(pair?.imei1 || '').trim();
                  const im2 = pair?.imei2 ? String(pair.imei2).trim() : '';
                  return missingSet.has(im1) || (Boolean(im2) && missingSet.has(im2));
                });
                if (matchedMissingPairs.length > 0) {
                  firstMissingImei2 = matchedMissingPairs[0]?.imei2;
                  const fallbackCost = Number(pData.costPrice) || 0;
                  const pairsCost = matchedMissingPairs.slice(0, discQty).reduce((sum, pair) => {
                    const c =
                      pair.costPrice !== undefined &&
                      pair.costPrice !== null &&
                      Number.isFinite(Number(pair.costPrice)) &&
                      Number(pair.costPrice) >= 0
                        ? Number(pair.costPrice)
                        : fallbackCost;
                    return sum + c;
                  }, 0);
                  const remainingUnpaired = Math.max(0, discQty - matchedMissingPairs.length);
                  specificTransitCostImpact = Math.round(pairsCost + remainingUnpaired * fallbackCost);
                }
              }

              const nextImeiPairs = Array.isArray(pData.imeiPairs)
                ? pData.imeiPairs.map(pair => {
                    const im1 = String(pair?.imei1 || '').trim();
                    const im2 = pair?.imei2 ? String(pair.imei2).trim() : '';
                    if (missingSet.has(im1) || (im2 && missingSet.has(im2))) {
                      return { ...pair, status: 'Quarantined' as const, activeTransferId: undefined };
                    }
                    if (receivedSet.has(im1) || (im2 && receivedSet.has(im2))) {
                      return {
                        ...pair,
                        status: 'In Stock' as const,
                        locationId: liveTransfer.toLocationId,
                        locationName: liveTransfer.toLocationName,
                        activeTransferId: undefined,
                      };
                    }
                    return pair;
                  })
                : pData.imeiPairs;

              let nextCostPrice = Number(pData.costPrice) || 0;
              if (Array.isArray(nextImeiPairs) && nextImeiPairs.length > 0) {
                const activeRemainingPairs = nextImeiPairs.filter(pair => {
                  const im1 = String(pair?.imei1 || '').trim();
                  if (!im1 || qImeiSet.has(im1)) return false;
                  return (
                    pair.status !== 'Quarantined' &&
                    pair.status !== 'Pending RMA' &&
                    pair.status !== 'Written-Off' &&
                    pair.status !== 'Sold' &&
                    pair.status !== 'RMA' &&
                    pair.status !== 'Defective'
                  );
                });
                const latestWithCost = [...activeRemainingPairs]
                  .reverse()
                  .find(pair => Number(pair.costPrice) > 0);
                if (latestWithCost && Number(latestWithCost.costPrice) > 0) {
                  nextCostPrice = Math.round(Number(latestWithCost.costPrice));
                }
              }

              const qPayload: Record<string, any> = {
                quarantinedStock: nextQuarantinedStock,
                imeiList: nextImeiList,
                quarantinedImeis: nextQuarantinedImeis,
                ...(nextImeiPairs !== undefined ? { imeiPairs: nextImeiPairs } : {}),
                ...(nextCostPrice > 0 ? { costPrice: nextCostPrice } : {}),
                updatedAt: nowIso,
                syncedAt: nowIso,
              };

              productQuarantineWrites.push({
                prodRef,
                deductStockQty,
                payload: qPayload,
              });

              committedProducts.push({
                ...pData,
                ...qPayload,
                stock: Math.max(0, liveStock - deductStockQty),
              });
            }

            const damageId = `dmg_trf_${liveTransfer.id}_${group.productId}_${Date.now()}`;
            const dmgLog: DamageLog = {
              id: damageId,
              logNumber: `DMG-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`,
              productId: group.productId,
              productName: pData?.name || group.productName || 'Device Transit Discrepancy',
              brand: pData?.brand || group.brand || 'Brand',
              category: pData?.category || 'accessories_gadgets',
              sku: pData?.sku || group.sku || 'SKU',
              barcode: pData?.barcode || 'BARCODE',
              serialOrImei: group.missingImeis[0],
              ...(firstMissingImei2 ? { imei2: firstMissingImei2 } : {}),
              costImpact: Math.round(specificTransitCostImpact),
              originalSellingPrice: (pData?.sellingPrice || 0) * discQty,
              quarantinedQuantity: discQty,
              locationId: liveTransfer.toLocationId,
              locationName: liveTransfer.toLocationName,
              transferId: liveTransfer.id,
              status: 'Quarantined',
              phase: 'assessment',
              reportedAt: nowIso,
              reportedBy: staff.name,
              damageReason: 'Transit / Delivery damage',
              quarantineNotes: `Transit shrinkage: ${discQty} unit(s) missing on receipt for ${liveTransfer.transferNumber}. Note: ${discrepancyReason || 'Discrepancy reported on delivery arrival'}`,
            };
            committedDamageLogs.push(dmgLog);
          } else if (pData && receivedSet.size > 0 && Array.isArray(pData.imeiPairs) && pData.imeiPairs.length > 0) {
            // Relocate verified received IMEI pairs to the destination branch and release 'In Transit' lock
            const nextImeiPairs = pData.imeiPairs.map(pair => {
              const im1 = String(pair?.imei1 || '').trim();
              const im2 = pair?.imei2 ? String(pair.imei2).trim() : '';
              if (receivedSet.has(im1) || (im2 && receivedSet.has(im2))) {
                return {
                  ...pair,
                  status: 'In Stock' as const,
                  locationId: liveTransfer.toLocationId,
                  locationName: liveTransfer.toLocationName,
                  activeTransferId: undefined,
                };
              }
              return pair;
            });

            const relocatePayload: Record<string, any> = {
              imeiPairs: nextImeiPairs,
              updatedAt: nowIso,
              syncedAt: nowIso,
            };

            productQuarantineWrites.push({
              prodRef,
              deductStockQty: 0,
              payload: relocatePayload,
            });

            committedProducts.push({
              ...pData,
              imeiPairs: nextImeiPairs,
              updatedAt: nowIso,
            });
          }
        }

        const totalReceivedQty = updatedItems.reduce((s, i) => s + i.receivedQty, 0);
        const updatedTransfer: StockTransfer = {
          ...liveTransfer,
          status: 'received',
          items: updatedItems,
          totalReceivedQty,
          receivedBy: { ...staff, date: nowIso },
          receivedAt: nowIso,
          discrepancyReason: discrepancyReason || undefined,
          damageLogId: committedDamageLogs[0]?.id || undefined,
          updatedAt: nowIso,
        };
        committedTransfer = updatedTransfer;

        // PHASE 3: ALL WRITES
        for (const bw of branchWrites) {
          transaction.set(bw.ref, sanitizeForFirestore(bw.payload), { merge: true });
        }

        for (const pq of productQuarantineWrites) {
          // Attach FieldValue.increment OUTSIDE sanitizeForFirestore to preserve its sentinel prototype
          transaction.update(pq.prodRef, {
            ...sanitizeForFirestore(pq.payload),
            ...(pq.deductStockQty > 0 ? { stock: increment(-pq.deductStockQty) } : {}),
          });
        }

        for (const group of groups) {
          for (const imei of group.receivedImeis) {
            const devRef = doc(db, 'device_units', imei);
            transaction.set(
              devRef,
              sanitizeForFirestore({
                imei,
                productId: group.productId,
                currentLocationId: liveTransfer.toLocationId,
                locationId: liveTransfer.toLocationId,
                locationName: liveTransfer.toLocationName,
                status: 'in_stock',
                activeTransferId: null,
                lastReceivedAt: nowIso,
                updatedAt: nowIso,
              }),
              { merge: true }
            );
          }

          for (const missingImei of group.missingImeis) {
            const devRef = doc(db, 'device_units', missingImei);
            transaction.set(
              devRef,
              sanitizeForFirestore({
                imei: missingImei,
                productId: group.productId,
                currentLocationId: liveTransfer.toLocationId,
                locationId: liveTransfer.toLocationId,
                locationName: liveTransfer.toLocationName,
                status: 'quarantined',
                activeTransferId: null,
                updatedAt: nowIso,
              }),
              { merge: true }
            );
          }
        }

        for (const dmg of committedDamageLogs) {
          transaction.set(doc(db, 'damageLogs', dmg.id), sanitizeForFirestore(dmg));
        }

        transaction.set(
          trfRef,
          sanitizeForFirestore({
            ...updatedTransfer,
            syncedAt: nowIso,
          }),
          { merge: true }
        );

        const auditId = `audit-trf-recv-${transferId}-${Date.now()}`;
        transaction.set(
          doc(db, 'auditLogs', auditId),
          sanitizeAuditLogForFirestore({
            id: auditId,
            timestamp: nowIso,
            staffId: staff.staffId || 'staff',
            staffName: staff.name || 'Branch Receiver',
            staffRole: 'Inventory_Staff',
            actionType: 'STOCK_TRANSFER_RECEIVED',
            category: 'inventory',
            severity: committedDamageLogs.length > 0 ? 'warning' : 'success',
            summary: `Atomically received transfer ${updatedTransfer.transferNumber} (${totalReceivedQty} unit(s) into ${updatedTransfer.toLocationName}${
              committedDamageLogs.length > 0 ? `, ${committedDamageLogs.length} transit discrepancy log(s)` : ''
            })`,
            details: {
              targetId: updatedTransfer.id,
              targetName: updatedTransfer.transferNumber,
              quantityChange: totalReceivedQty,
            },
            syncedAt: nowIso,
          })
        );
      });

      // PHASE 4: MIRROR COMMITTED STATE LOCALLY (triggerSync = false)
      for (const b of committedBranches) {
        StorageService.saveBranchInventory(b, false);
      }
      if (committedProducts.length > 0) {
        const localProds = [...StorageService.getProducts()];
        for (const cp of committedProducts) {
          const idx = localProds.findIndex(p => p.id === cp.id);
          if (idx >= 0) localProds[idx] = cp;
        }
        StorageService.saveProducts(localProds, false);
      }
      if (committedDamageLogs.length > 0) {
        const localDamageLogs = StorageService.getDamageLogs();
        StorageService.saveDamageLogs([...committedDamageLogs, ...localDamageLogs], false);
      }
      if (committedTransfer) {
        StorageService.saveStockTransfer(committedTransfer, false);
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('mobileshop_data_updated', {
            detail: { key: STORAGE_KEYS.STOCK_TRANSFERS, timestamp: Date.now() },
          })
        );
      }

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
      return { success: true, transfer: committedTransfer, damageLogsCreated: committedDamageLogs };
    } catch (err: any) {
      console.error('[FirestoreSync] executeAtomicTransferReceive error:', err);
      return { success: false, error: err?.message || 'Failed to receive stock transfer in Cloud.' };
    }
  }

  /**
   * Executes Cloud-First atomic Transfer Rejection:
   * - Reads live stock_transfers/{id} first and REQUIRES live status in ('requested', 'approved')
   * - Blocks double-reject and blocks rejecting already dispatched/received transfers
   * - Releases origin reservedStock using authoritative liveTransfer.items (grouped by productId)
   */
  public async executeAtomicTransferReject(
    transferId: string,
    staff: { staffId: string; name: string },
    reason: string
  ): Promise<{ success: boolean; error?: string; transfer?: StockTransfer }> {
    if (!FirebaseAuthService.isAuthenticated()) {
      return {
        success: false,
        error: 'Cloud authentication is required to reject stock transfers.',
      };
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        success: false,
        error: 'Internet connection is required to reject a transfer and release reserved stock in Cloud.',
      };
    }

    const nowIso = new Date().toISOString();

    try {
      const committedBranches: BranchInventory[] = [];
      let committedTransfer: StockTransfer | undefined;

      await runTransaction(db, async (transaction) => {
        // PHASE 1: ALL READS FIRST
        const trfRef = doc(db, 'stock_transfers', transferId);
        const trfSnap = await transaction.get(trfRef);
        if (!trfSnap.exists()) {
          throw new Error('Transfer record not found in Cloud.');
        }

        const liveTransfer = trfSnap.data() as StockTransfer;
        if (liveTransfer.status !== 'requested' && liveTransfer.status !== 'approved') {
          throw new Error(
            `Cannot reject ${liveTransfer.transferNumber}: current Cloud status is "${liveTransfer.status}". Only "requested" or "approved" transfers can be rejected.`
          );
        }

        // Group authoritative liveTransfer.items by productId
        const groupedMap = new Map<string, { productId: string; totalRequestedQty: number }>();
        for (const item of liveTransfer.items) {
          const qty = Math.max(0, Number(item.requestedQty) || 0);
          if (!item.productId || qty <= 0) continue;
          const existing = groupedMap.get(item.productId);
          if (existing) {
            existing.totalRequestedQty += qty;
          } else {
            groupedMap.set(item.productId, { productId: item.productId, totalRequestedQty: qty });
          }
        }
        const groups = Array.from(groupedMap.values());

        const branchReads: Array<{
          group: { productId: string; totalRequestedQty: number };
          ref: any;
          current?: BranchInventory;
        }> = [];
        for (const group of groups) {
          const bRef = doc(db, 'branch_inventory', `${group.productId}_${liveTransfer.fromLocationId}`);
          const snap = await transaction.get(bRef);
          branchReads.push({
            group,
            ref: bRef,
            current: snap.exists() ? (snap.data() as BranchInventory) : undefined,
          });
        }

        // PHASE 2 & 3: ALL WRITES
        committedBranches.length = 0;
        for (const { group, ref: bRef, current } of branchReads) {
          if (current) {
            const currOnHand = Number(current.onHandStock) || 0;
            const newReserved = Math.max(0, (Number(current.reservedStock) || 0) - group.totalRequestedQty);
            const nextBranch: BranchInventory = {
              ...current,
              id: `${group.productId}_${liveTransfer.fromLocationId}`,
              productId: group.productId,
              locationId: liveTransfer.fromLocationId,
              onHandStock: currOnHand,
              reservedStock: newReserved,
              availableStock: Math.max(0, currOnHand - newReserved),
              updatedAt: nowIso,
            };
            transaction.update(bRef, {
              reservedStock: newReserved,
              availableStock: nextBranch.availableStock,
              updatedAt: nowIso,
            });
            committedBranches.push(nextBranch);
          }
        }

        const updatedTransfer: StockTransfer = {
          ...liveTransfer,
          status: 'rejected',
          rejectedBy: { ...staff, date: nowIso },
          rejectionReason: reason || 'Transfer request declined by manager',
          updatedAt: nowIso,
        };
        committedTransfer = updatedTransfer;

        transaction.set(
          trfRef,
          sanitizeForFirestore({
            ...updatedTransfer,
            syncedAt: nowIso,
          }),
          { merge: true }
        );

        const auditId = `audit-trf-rej-${transferId}-${Date.now()}`;
        transaction.set(
          doc(db, 'auditLogs', auditId),
          sanitizeAuditLogForFirestore({
            id: auditId,
            timestamp: nowIso,
            staffId: staff.staffId || 'staff',
            staffName: staff.name || 'Store Manager',
            staffRole: 'Manager',
            actionType: 'STOCK_TRANSFER_REJECTED',
            category: 'inventory',
            severity: 'warning',
            summary: `Rejected transfer ${updatedTransfer.transferNumber} and released reserved stock at ${updatedTransfer.fromLocationName}`,
            details: {
              targetId: updatedTransfer.id,
              targetName: updatedTransfer.transferNumber,
              reason: updatedTransfer.rejectionReason,
            },
            syncedAt: nowIso,
          })
        );
      });

      // PHASE 4: MIRROR COMMITTED STATE LOCALLY (triggerSync = false)
      for (const b of committedBranches) {
        StorageService.saveBranchInventory(b, false);
      }
      if (committedTransfer) {
        StorageService.saveStockTransfer(committedTransfer, false);
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('mobileshop_data_updated', {
            detail: { key: STORAGE_KEYS.STOCK_TRANSFERS, timestamp: Date.now() },
          })
        );
      }

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
      return { success: true, transfer: committedTransfer };
    } catch (err: any) {
      console.error('[FirestoreSync] executeAtomicTransferReject error:', err);
      return { success: false, error: err?.message || 'Failed to reject stock transfer in Cloud.' };
    }
  }

  /**
   * Cloud-First Atomic Purchase Order Receiving (Stage 3).
   * Atomically updates products (stock via FieldValue.increment + merged IMEIs + cost/selling prices),
   * branch_inventory, device_units, priceChanges, preOrders, purchases (inventoryUpdated: true), and auditLogs
   * in a single Firestore runTransaction. Mirrors committed state to localStorage with triggerSync = false
   * so syncProduct() never strips stock/IMEIs and onSnapshot never overwrites stock back down.
   */
  public async executeAtomicPurchaseReceive(
    purchaseId: string,
    data: {
      deliveryCharges: number;
      receivedBy: string;
      receivingNotes?: string;
      receivedDate?: string;
      updatedItems?: PurchaseItem[];
    }
  ): Promise<{ success: boolean; error?: string; finalizedPurchase?: PurchaseRecord }> {
    if (!FirebaseAuthService.isAuthenticated()) {
      return {
        success: false,
        error: 'Cloud authentication is required to receive goods and update inventory. Please sign in and try again.',
      };
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        success: false,
        error: 'Internet connection is required to receive goods and sync stock to Cloud. Please reconnect and try again.',
      };
    }

    const existingPurchases = StorageService.getPurchases();
    const rawTarget = existingPurchases.find(p => p.id === purchaseId);
    if (!rawTarget) {
      return { success: false, error: 'Purchase order not found.' };
    }

    const nowIso = new Date().toISOString();
    const receivingLocId = (rawTarget as any).locationId || StorageService.getActiveLocationId();
    const receivingLocName =
      StorageService.getLocations().find(l => l.id === receivingLocId)?.name || 'Main Store';

    // Clone purchase so local state is never mutated before cloud transaction commits
    const workingPurchase: PurchaseRecord = JSON.parse(JSON.stringify(rawTarget));
    if (data.updatedItems && data.updatedItems.length > 0) {
      workingPurchase.items = JSON.parse(JSON.stringify(data.updatedItems));
      workingPurchase.subtotal = workingPurchase.items.reduce((acc, item) => acc + (Number(item.totalCost) || 0), 0);
    }

    workingPurchase.status = 'received';
    workingPurchase.deliveryCharges = Number(data.deliveryCharges || 0);
    workingPurchase.shippingFee = workingPurchase.deliveryCharges;
    workingPurchase.grandTotal =
      (Number(workingPurchase.subtotal) || 0) +
      (Number(workingPurchase.otherCosts) || 0) +
      workingPurchase.deliveryCharges;
    workingPurchase.totalLandedCost = workingPurchase.grandTotal;
    workingPurchase.receivedBy = data.receivedBy;
    workingPurchase.receivedAt = data.receivedDate || nowIso;
    workingPurchase.receivingNotes = data.receivingNotes;
    (workingPurchase as any).locationId = receivingLocId;

    const supplierGoodsTotal = Math.round(
      (Number(workingPurchase.subtotal) || 0) + (Number(workingPurchase.otherCosts) || 0)
    );
    if (workingPurchase.isFullyPaid && (!workingPurchase.amountPaid || workingPurchase.amountPaid < supplierGoodsTotal)) {
      workingPurchase.amountPaid = supplierGoodsTotal;
    }
    workingPurchase.balanceDue = Math.max(0, supplierGoodsTotal - Math.round(Number(workingPurchase.amountPaid) || 0));
    workingPurchase.paymentStatus =
      workingPurchase.balanceDue <= 0
        ? 'paid'
        : (Number(workingPurchase.amountPaid) || 0) > 0
          ? 'partial'
          : 'unpaid';

    // Resolve each PurchaseItem to a canonical productId and group duplicate-product lines
    // (e.g. paid line + supplier bonus FOC line for the same variant in one PO)
    const localProducts = StorageService.getProducts();
    const virtualNewProducts: Product[] = [];

    const resolveMatchingLocalProduct = (item: PurchaseItem): Product | undefined => {
      const searchPool = [...localProducts, ...virtualNewProducts];
      if (item.productId && !item.productId.startsWith('prod-draft-')) {
        const byId = searchPool.find(p => p.id === item.productId);
        if (byId) return byId;
      }
      const exact = findExactVariantMatch(searchPool, item);
      if (exact) return exact;

      const cleanBrand = normalizeVariantText(item.brand);
      const cleanName = normalizeVariantText(item.name);
      const cleanCat = canonicalCategory(item.category);
      const itemChild = normalizeVariantText(item.childCategory || item.variant);
      return searchPool.find(p => {
        if (canonicalCategory(p.category) !== cleanCat) return false;
        if (cleanBrand && normalizeVariantText(p.brand) !== cleanBrand) return false;
        const pChild = normalizeVariantText(p.childCategory || p.variant);
        if (itemChild !== pChild) return false;
        const pName = normalizeVariantText(p.name);
        const pModel = p.model ? normalizeVariantText(p.model) : '';
        return (
          pName === cleanName ||
          pModel === cleanName ||
          (cleanBrand && pName === `${cleanBrand} ${cleanName}`.trim())
        );
      });
    };

    interface ReceiveProductGroup {
      productId: string;
      localTemplate?: Product;
      items: PurchaseItem[];
      totalQty: number;
      incomingImeiPairs: ImeiPair[];
      incomingImeiList: string[];
      imeiPairMap: Map<string, ImeiPair>;
    }

    const groupsMap = new Map<string, ReceiveProductGroup>();
    const seenImeisInPo = new Set<string>();
    const preOrderAllocations = new Map<
      string,
      {
        preOrderId: string;
        productId: string;
        productName: string;
        allocatedImei?: string;
        allocatedImei2?: string;
        allocatedBarcode?: string;
        allocatedSku?: string;
        allocatedCostPrice: number;
      }
    >();

    const totalPoUnitsForLanded = workingPurchase.items.reduce(
      (sum, it) => sum + Math.max(0, Number(it.quantity) || 0),
      0
    );
    const deliveryPerUnit =
      totalPoUnitsForLanded > 0 ? Math.round((Number(workingPurchase.deliveryCharges) || 0) / totalPoUnitsForLanded) : 0;

    for (let idx = 0; idx < workingPurchase.items.length; idx++) {
      const item = workingPurchase.items[idx];
      item.landedUnitCost = Math.round((Number(item.unitCost) || 0) + deliveryPerUnit);
      const qty = Math.max(0, Number(item.quantity) || 0);
      if (qty <= 0) continue;

      let matched = resolveMatchingLocalProduct(item);
      let resolvedId: string;

      if (matched) {
        resolvedId = matched.id;
        item.productId = resolvedId;
      } else {
        resolvedId =
          item.productId &&
          !item.productId.startsWith('prod-draft-') &&
          !localProducts.some(p => p.id === item.productId) &&
          !virtualNewProducts.some(p => p.id === item.productId)
            ? item.productId
            : `prod-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 6)}`;
        item.productId = resolvedId;

        const templateProd: Product = {
          id: resolvedId,
          name: item.name,
          brand: item.brand,
          model: item.name,
          category: item.category,
          subCategory: item.subCategory,
          childCategory: item.childCategory || item.variant,
          variant: item.variant || item.childCategory,
          condition: item.condition || 'brand_new',
          sku: item.sku || `SKU-${Date.now().toString().slice(-6)}-${idx}`,
          barcode: item.barcode || `${Math.floor(100000000000 + Math.random() * 900000000000)}`,
          costPrice: item.unitCost,
          sellingPrice: item.sellingPrice,
          stock: 0,
          minStockAlert: item.minStockAlert !== undefined ? item.minStockAlert : 0,
          warrantyMonths: item.warrantyMonths !== undefined ? item.warrantyMonths : 12,
          description: item.description || '',
          ram: item.ram,
          rom: item.rom,
          storage: item.storage,
          color: item.color,
          batteryHealth: item.batteryHealth,
          imeiPairs: [],
          dualImei: item.dualImei ?? true,
          imeiList: [],
          supplierId: workingPurchase.supplierId,
          supplierName: workingPurchase.supplierName,
          lastRestockedAt: workingPurchase.date,
          isGiftItem: item.isGiftItem || item.isFoc,
          focType: item.focType,
        };
        virtualNewProducts.push(templateProd);
        matched = templateProd;
      }

      let group = groupsMap.get(resolvedId);
      if (!group) {
        group = {
          productId: resolvedId,
          localTemplate: matched,
          items: [],
          totalQty: 0,
          incomingImeiPairs: [],
          incomingImeiList: [],
          imeiPairMap: new Map<string, ImeiPair>(),
        };
        groupsMap.set(resolvedId, group);
      }

      group.items.push(item);
      group.totalQty += qty;

      // Collect and validate IMEIs for duplicates inside the same PO
      const itemImeis = new Set<string>();
      if (Array.isArray(item.imeiPairs)) {
        for (const pair of item.imeiPairs) {
          const clean1 = String(pair?.imei1 || '').trim();
          const clean2 = pair?.imei2 ? String(pair.imei2).trim() : undefined;
          if (!clean1) continue;
          if (seenImeisInPo.has(clean1)) {
            return {
              success: false,
              error: `Duplicate IMEI "${clean1}" found inside PO #${workingPurchase.purchaseOrderNumber}. Each IMEI must be unique.`,
            };
          }
          seenImeisInPo.add(clean1);
          itemImeis.add(clean1);
          const pairUnitCost =
            item.isFoc && (item.focType === 'supplier_bonus' || item.focType === 'shop_funded_expensed')
              ? 0
              : Math.max(0, Math.round(Number(pair.costPrice ?? item.unitCost) || 0));
          const pairSellingPrice = Math.max(
            0,
            Math.round(Number(pair.sellingPrice ?? item.sellingPrice) || 0)
          );
          const cleanPair: ImeiPair = {
            ...pair,
            imei1: clean1,
            imei2: clean2,
            costPrice: pairUnitCost,
            ...(pairSellingPrice > 0 ? { sellingPrice: pairSellingPrice } : {}),
            receivedDate: workingPurchase.receivedAt || workingPurchase.date || nowIso,
            status: pair.status || 'In Stock',
            locationId: pair.locationId || receivingLocId,
            locationName: pair.locationName || receivingLocName,
          };
          group.incomingImeiPairs.push(cleanPair);
          group.imeiPairMap.set(clean1, cleanPair);

          if (pair.allocatedPreOrderId) {
            preOrderAllocations.set(pair.allocatedPreOrderId, {
              preOrderId: pair.allocatedPreOrderId,
              productId: resolvedId,
              productName: matched?.name || item.name,
              allocatedImei: clean1,
              allocatedImei2: clean2,
              allocatedBarcode: matched?.barcode || item.barcode,
              allocatedSku: matched?.sku || item.sku,
              allocatedCostPrice: item.unitCost,
            });
          }
        }
      }

      if (Array.isArray(item.imeiList)) {
        for (const rawIm of item.imeiList) {
          const cleanIm = String(rawIm || '').trim();
          if (!cleanIm) continue;
          // If already captured via imeiPairs for this same item, don't double-flag
          if (itemImeis.has(cleanIm)) continue;
          if (seenImeisInPo.has(cleanIm)) {
            return {
              success: false,
              error: `Duplicate IMEI "${cleanIm}" found inside PO #${workingPurchase.purchaseOrderNumber}. Each IMEI must be unique.`,
            };
          }
          seenImeisInPo.add(cleanIm);
          itemImeis.add(cleanIm);
        }
      }

      itemImeis.forEach(im => group!.incomingImeiList.push(im));

      if (item.allocatedPreOrderId && !preOrderAllocations.has(item.allocatedPreOrderId)) {
        const firstImei = item.imeiPairs?.[0]?.imei1 || item.imeiList?.[0];
        const secondImei = item.imeiPairs?.[0]?.imei2;
        preOrderAllocations.set(item.allocatedPreOrderId, {
          preOrderId: item.allocatedPreOrderId,
          productId: resolvedId,
          productName: matched?.name || item.name,
          allocatedImei: firstImei ? String(firstImei).trim() : undefined,
          allocatedImei2: secondImei ? String(secondImei).trim() : undefined,
          allocatedBarcode: matched?.barcode || item.barcode,
          allocatedSku: matched?.sku || item.sku,
          allocatedCostPrice: item.unitCost,
        });
      }
    }

    const groups = Array.from(groupsMap.values());
    const allIncomingImeis = Array.from(seenImeisInPo);
    const totalUnits = groups.reduce((s, g) => s + g.totalQty, 0);

    // Guard against Firestore's 500-operation per transaction limit
    const estimatedWrites = groups.length * 2 + allIncomingImeis.length + preOrderAllocations.size + groups.length + 2;
    if (estimatedWrites > 480) {
      return {
        success: false,
        error: `This shipment requires ${estimatedWrites} atomic cloud operations (Firestore limit is 500). Please split very large serialized shipments into smaller purchase orders.`,
      };
    }

    try {
      interface CommittedProductState {
        productId: string;
        existedInCloud: boolean;
        committedProduct: Product;
        committedBranch: BranchInventory;
      }

      const committedProducts: CommittedProductState[] = [];
      const committedPriceChanges: PriceChangeRecord[] = [];
      const committedPreOrders: PreOrder[] = [];
      let alreadyProcessed = false;

      await runTransaction(db, async (transaction) => {
        // ============================================================
        // PHASE 1: ALL READS FIRST (Firestore Transaction Requirement)
        // ============================================================
        const purchaseRef = doc(db, 'purchases', workingPurchase.id);
        const purchaseSnap = await transaction.get(purchaseRef);

        const groupReads = new Map<
          string,
          {
            prodRef: any;
            prodSnap: any;
            branchRef: any;
            branchSnap: any;
          }
        >();
        for (const group of groups) {
          const prodRef = doc(db, 'products', group.productId);
          const branchRef = doc(db, 'branch_inventory', `${group.productId}_${receivingLocId}`);
          const [prodSnap, branchSnap] = await Promise.all([
            transaction.get(prodRef),
            transaction.get(branchRef),
          ]);
          groupReads.set(group.productId, { prodRef, prodSnap, branchRef, branchSnap });
        }

        const deviceUnitReads = new Map<string, { ref: any; snap: any }>();
        for (const imei of allIncomingImeis) {
          const unitRef = doc(db, 'device_units', imei);
          const unitSnap = await transaction.get(unitRef);
          deviceUnitReads.set(imei, { ref: unitRef, snap: unitSnap });
        }

        const preOrderReads = new Map<string, { ref: any; snap: any }>();
        for (const preOrderId of preOrderAllocations.keys()) {
          const poRef = doc(db, 'preOrders', preOrderId);
          const poSnap = await transaction.get(poRef);
          preOrderReads.set(preOrderId, { ref: poRef, snap: poSnap });
        }

        // ============================================================
        // PHASE 2: IDEMPOTENCY & VALIDATION CHECKS
        // ============================================================
        if (purchaseSnap.exists() && purchaseSnap.data()?.inventoryUpdated === true) {
          alreadyProcessed = true;
          return;
        }

        // Reject duplicate / already-in-stock / already-sold IMEIs in cloud device_units
        for (const imei of allIncomingImeis) {
          const unitRead = deviceUnitReads.get(imei);
          if (unitRead?.snap.exists()) {
            const unitData = unitRead.snap.data() as any;
            const status = String(unitData?.status || '');
            if (status === 'in_stock' || status === 'sold' || status === 'in_transit') {
              throw new Error(
                `IMEI "${imei}" already exists in Cloud inventory (status: ${status}${
                  unitData?.productName ? `, product: ${unitData.productName}` : ''
                }). Duplicate or previously sold IMEIs cannot be received again.`
              );
            }
          }
        }

        // Clear transient buffers in case Firestore retries the transaction on contention
        committedProducts.length = 0;
        committedPriceChanges.length = 0;
        committedPreOrders.length = 0;

        const productWrites: Array<{
          prodRef: any;
          existedInCloud: boolean;
          updatePayload?: Record<string, any>;
          incrementQty?: number;
          newProductPayload?: Product;
          branchRef: any;
          branchPayload: BranchInventory;
        }> = [];

        for (const group of groups) {
          const read = groupReads.get(group.productId)!;
          const existedInCloud = read.prodSnap.exists();
          const liveProd = existedInCloud ? (read.prodSnap.data() as Product) : undefined;

          if (liveProd) {
            // Check incoming IMEIs against live cloud product's active IMEIs
            const liveImeiSet = new Set<string>([
              ...(Array.isArray(liveProd.imeiList) ? liveProd.imeiList.map(s => String(s).trim()) : []),
              ...(Array.isArray(liveProd.imeiPairs)
                ? liveProd.imeiPairs.map(p => String(p?.imei1 || '').trim()).filter(Boolean)
                : []),
            ]);
            for (const im of group.incomingImeiList) {
              if (liveImeiSet.has(im)) {
                throw new Error(
                  `IMEI "${im}" is already registered on "${liveProd.name}" in Cloud inventory. Duplicate intake blocked.`
                );
              }
            }

            const baseCloudStock = Number(liveProd.stock) || 0;
            let runningStock = baseCloudStock;
            let runningCost = Number(liveProd.costPrice) || 0;
            let runningSelling = Number(liveProd.sellingPrice) || 0;

            const catalogPatches: Record<string, any> = {
              lastRestockedAt: workingPurchase.date,
              updatedAt: nowIso,
              syncedAt: nowIso,
              archived: false,
            };

            for (const item of group.items) {
              const oldCost = runningCost;
              const oldSelling = runningSelling;
              const itemQty = Math.max(0, Number(item.quantity) || 0);
              const incomingUnitCost =
                item.isFoc && (item.focType === 'supplier_bonus' || item.focType === 'shop_funded_expensed' || item.unitCost === 0)
                  ? 0
                  : Math.max(0, Number(item.unitCost) || 0);

              const isSerializedGroup =
                isPhoneCategory(liveProd.category) ||
                group.incomingImeiPairs.length > 0 ||
                (Array.isArray(liveProd.imeiPairs) && liveProd.imeiPairs.length > 0);

              if (itemQty > 0) {
                if (isSerializedGroup) {
                  // Serialized phones track exact unit cost per IMEI in imeiPairs; keep catalog costPrice at the latest received paid unit cost
                  if (incomingUnitCost > 0 || runningStock === 0) {
                    runningCost = Math.round(incomingUnitCost);
                  }
                } else if (runningStock > 0 && oldCost >= 0) {
                  // Moving Weighted Average Cost (AVCO) for bulk non-IMEI items/accessories
                  runningCost = Math.round(
                    (runningStock * oldCost + itemQty * incomingUnitCost) / (runningStock + itemQty)
                  );
                } else {
                  runningCost = Math.round(incomingUnitCost);
                }
              }

              if (item.sellingPrice > 0) {
                runningSelling = item.sellingPrice;
              }
              runningStock += itemQty;

              if (item.subCategory) catalogPatches.subCategory = item.subCategory;
              if (item.childCategory || item.variant) {
                catalogPatches.childCategory = item.childCategory || item.variant;
                catalogPatches.variant = item.variant || item.childCategory;
              }
              if (item.condition) catalogPatches.condition = item.condition;
              if (item.ram && (!liveProd.ram || liveProd.ram === '-')) catalogPatches.ram = item.ram;
              if (item.rom && !liveProd.rom) catalogPatches.rom = item.rom;
              if (item.color && !liveProd.color) catalogPatches.color = item.color;
              if (item.warrantyMonths !== undefined) catalogPatches.warrantyMonths = item.warrantyMonths;
              if (item.description) catalogPatches.description = item.description;
              if (item.minStockAlert !== undefined) catalogPatches.minStockAlert = item.minStockAlert;

              if (
                (item.sellingPrice > 0 && item.sellingPrice !== oldSelling) ||
                (item.unitCost > 0 && item.unitCost !== oldCost)
              ) {
                const newSelling = item.sellingPrice > 0 ? item.sellingPrice : oldSelling;
                const newCost = item.unitCost > 0 ? item.unitCost : oldCost;
                const priceDelta = newSelling - oldSelling;
                const pctChange = oldSelling > 0 ? Number(((priceDelta / oldSelling) * 100).toFixed(1)) : 0;
                const oldMargin =
                  oldSelling > 0 ? Number((((oldSelling - oldCost) / oldSelling) * 100).toFixed(1)) : 0;
                const newMargin =
                  newSelling > 0 ? Number((((newSelling - newCost) / newSelling) * 100).toFixed(1)) : 0;

                committedPriceChanges.push({
                  id: `pc-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
                  productId: liveProd.id,
                  productName: liveProd.name,
                  timestamp: nowIso,
                  oldSellingPrice: oldSelling,
                  newSellingPrice: newSelling,
                  oldCostPrice: oldCost,
                  newCostPrice: newCost,
                  priceDelta,
                  percentageChange: pctChange,
                  oldMarginPercent: oldMargin,
                  newMarginPercent: newMargin,
                  reason: 'supplier_cost_change',
                  reasonNotes: `Price revised from Purchase Invoice #${workingPurchase.purchaseOrderNumber}`,
                  changedBy: workingPurchase.receivedBy || workingPurchase.createdBy || 'Authorized Staff',
                  effectiveDate: nowIso.split('T')[0],
                });
              }
            }

            // Merge IMEIs safely onto live cloud arrays
            const existingPairs = Array.isArray(liveProd.imeiPairs) ? liveProd.imeiPairs : [];
            const existingImei1Set = new Set(existingPairs.map(p => String(p?.imei1 || '').trim()));
            const mergedPairs = [
              ...existingPairs,
              ...group.incomingImeiPairs.filter(p => !existingImei1Set.has(p.imei1)),
            ];

            const mergedListSet = new Set<string>(
              Array.isArray(liveProd.imeiList) ? liveProd.imeiList.map(s => String(s).trim()).filter(Boolean) : []
            );
            group.incomingImeiList.forEach(im => mergedListSet.add(im));
            const mergedList = Array.from(mergedListSet);

            const updatePayload: Record<string, any> = {
              ...catalogPatches,
              costPrice: runningCost,
              sellingPrice: runningSelling,
              imeiPairs: mergedPairs,
              imeiList: mergedList,
            };

            const branchData = read.branchSnap.exists() ? (read.branchSnap.data() as BranchInventory) : undefined;
            const currOnHand = Number(branchData?.onHandStock) || 0;
            const currReserved = Number(branchData?.reservedStock) || 0;
            const nextOnHand = currOnHand + group.totalQty;
            const branchPayload: BranchInventory = {
              id: `${group.productId}_${receivingLocId}`,
              productId: group.productId,
              locationId: receivingLocId,
              onHandStock: nextOnHand,
              reservedStock: currReserved,
              availableStock: Math.max(0, nextOnHand - currReserved),
              minThreshold: branchData?.minThreshold ?? liveProd.minStockAlert ?? 0,
              localSellingPrice: branchData?.localSellingPrice,
              updatedAt: nowIso,
            };

            productWrites.push({
              prodRef: read.prodRef,
              existedInCloud: true,
              updatePayload,
              incrementQty: group.totalQty,
              branchRef: read.branchRef,
              branchPayload,
            });

            committedProducts.push({
              productId: group.productId,
              existedInCloud: true,
              committedProduct: {
                ...liveProd,
                ...updatePayload,
                stock: baseCloudStock + group.totalQty,
              },
              committedBranch: branchPayload,
            });
          } else {
            // Brand-new product creation in Cloud
            const firstItem = group.items[0];
            let runningStock = 0;
            let runningCost = Number(firstItem.unitCost) || 0;
            let runningSelling = Number(firstItem.sellingPrice) || 0;

            for (const item of group.items) {
              const itemQty = Math.max(0, Number(item.quantity) || 0);
              const incomingUnitCost =
                item.isFoc && (item.focType === 'supplier_bonus' || item.focType === 'shop_funded_expensed' || item.unitCost === 0)
                  ? 0
                  : Math.max(0, Number(item.unitCost) || 0);
              const isSerializedNewGroup =
                isPhoneCategory(firstItem.category) || group.incomingImeiPairs.length > 0;
              if (itemQty > 0) {
                if (isSerializedNewGroup) {
                  if (incomingUnitCost > 0 || runningStock === 0) {
                    runningCost = Math.round(incomingUnitCost);
                  }
                } else if (runningStock > 0) {
                  runningCost = Math.round(
                    (runningStock * runningCost + itemQty * incomingUnitCost) / (runningStock + itemQty)
                  );
                } else {
                  runningCost = Math.round(incomingUnitCost);
                }
              }
              if (item.sellingPrice > 0) {
                runningSelling = item.sellingPrice;
              }
              runningStock += itemQty;
            }

            const baseTemplate = group.localTemplate;
            const newProduct: Product = {
              id: group.productId,
              name: baseTemplate?.name || firstItem.name,
              brand: baseTemplate?.brand || firstItem.brand,
              model: baseTemplate?.model || firstItem.name,
              category: baseTemplate?.category || firstItem.category,
              subCategory: firstItem.subCategory || baseTemplate?.subCategory,
              childCategory: firstItem.childCategory || firstItem.variant || baseTemplate?.childCategory,
              variant: firstItem.variant || firstItem.childCategory || baseTemplate?.variant,
              condition: firstItem.condition || baseTemplate?.condition || 'brand_new',
              sku: firstItem.sku || baseTemplate?.sku || `SKU-${Date.now().toString().slice(-6)}`,
              barcode:
                firstItem.barcode ||
                baseTemplate?.barcode ||
                `${Math.floor(100000000000 + Math.random() * 900000000000)}`,
              costPrice: runningCost,
              sellingPrice: runningSelling,
              stock: group.totalQty,
              minStockAlert:
                firstItem.minStockAlert !== undefined
                  ? firstItem.minStockAlert
                  : baseTemplate?.minStockAlert ?? 0,
              warrantyMonths:
                firstItem.warrantyMonths !== undefined
                  ? firstItem.warrantyMonths
                  : baseTemplate?.warrantyMonths ?? 12,
              description: firstItem.description || baseTemplate?.description || '',
              ram: firstItem.ram || baseTemplate?.ram,
              rom: firstItem.rom || baseTemplate?.rom,
              storage: firstItem.storage || baseTemplate?.storage,
              color: firstItem.color || baseTemplate?.color,
              batteryHealth: firstItem.batteryHealth || baseTemplate?.batteryHealth,
              imeiPairs: group.incomingImeiPairs,
              dualImei: firstItem.dualImei ?? baseTemplate?.dualImei ?? true,
              imeiList: group.incomingImeiList,
              supplierId: workingPurchase.supplierId,
              supplierName: workingPurchase.supplierName,
              lastRestockedAt: workingPurchase.date,
              isGiftItem: firstItem.isGiftItem || firstItem.isFoc,
              focType: firstItem.focType,
            };

            const branchData = read.branchSnap.exists() ? (read.branchSnap.data() as BranchInventory) : undefined;
            const currOnHand = Number(branchData?.onHandStock) || 0;
            const currReserved = Number(branchData?.reservedStock) || 0;
            const nextOnHand = currOnHand + group.totalQty;
            const branchPayload: BranchInventory = {
              id: `${group.productId}_${receivingLocId}`,
              productId: group.productId,
              locationId: receivingLocId,
              onHandStock: nextOnHand,
              reservedStock: currReserved,
              availableStock: Math.max(0, nextOnHand - currReserved),
              minThreshold: branchData?.minThreshold ?? newProduct.minStockAlert ?? 0,
              localSellingPrice: branchData?.localSellingPrice,
              updatedAt: nowIso,
            };

            productWrites.push({
              prodRef: read.prodRef,
              existedInCloud: false,
              newProductPayload: newProduct,
              branchRef: read.branchRef,
              branchPayload,
            });

            committedProducts.push({
              productId: group.productId,
              existedInCloud: false,
              committedProduct: newProduct,
              committedBranch: branchPayload,
            });
          }
        }

        // ============================================================
        // PHASE 3: ALL WRITES (AFTER EVERY READ & CHECK SUCCEEDED)
        // ============================================================
        for (const pw of productWrites) {
          if (pw.existedInCloud && pw.updatePayload) {
            // Attach FieldValue.increment OUTSIDE sanitizeForFirestore so its sentinel prototype is preserved
            transaction.update(pw.prodRef, {
              ...sanitizeForFirestore(pw.updatePayload),
              stock: increment(pw.incrementQty || 0),
            });
          } else if (pw.newProductPayload) {
            transaction.set(
              pw.prodRef,
              sanitizeForFirestore({
                ...pw.newProductPayload,
                archived: false,
                updatedAt: nowIso,
                syncedAt: nowIso,
              })
            );
          }

          transaction.set(pw.branchRef, sanitizeForFirestore(pw.branchPayload), { merge: true });
        }

        // Write price change history entries
        for (const pc of committedPriceChanges) {
          transaction.set(doc(db, 'priceChanges', pc.id), sanitizeForFirestore(pc));
        }

        // Write serialized device_units documents
        for (const group of groups) {
          const committed = committedProducts.find(c => c.productId === group.productId)?.committedProduct;
          for (const imei of group.incomingImeiList) {
            const unitRead = deviceUnitReads.get(imei);
            if (!unitRead) continue;
            const pair = group.imeiPairMap.get(imei);
            transaction.set(
              unitRead.ref,
              sanitizeForFirestore({
                imei,
                imei2: pair?.imei2 || null,
                productId: group.productId,
                productName: committed?.name || group.items[0]?.name || '',
                brand: committed?.brand || group.items[0]?.brand || '',
                category: committed?.category || group.items[0]?.category || '',
                costPrice: pair?.costPrice ?? committed?.costPrice ?? group.items[0]?.unitCost ?? 0,
                sellingPrice: pair?.sellingPrice ?? committed?.sellingPrice ?? group.items[0]?.sellingPrice ?? 0,
                currentLocationId: receivingLocId,
                locationId: receivingLocId,
                locationName: receivingLocName,
                status: 'in_stock',
                purchaseId: workingPurchase.id,
                purchaseOrderNumber: workingPurchase.purchaseOrderNumber,
                receivedAt: workingPurchase.receivedAt,
                updatedAt: nowIso,
              }),
              { merge: true }
            );
          }
        }

        // Update allocated Pre-Orders (Late-Linking Stage 2)
        for (const [preOrderId, alloc] of preOrderAllocations.entries()) {
          const poRead = preOrderReads.get(preOrderId);
          if (poRead?.snap.exists()) {
            const existingOrder = poRead.snap.data() as PreOrder;
            const updatedOrder: PreOrder = {
              ...existingOrder,
              status: 'Stock Arrived',
              productId: alloc.productId,
              productName: alloc.productName,
              allocatedImei: alloc.allocatedImei || existingOrder.allocatedImei,
              allocatedImei2: alloc.allocatedImei2 || existingOrder.allocatedImei2,
              allocatedBarcode: alloc.allocatedBarcode,
              allocatedSku: alloc.allocatedSku,
              allocatedCostPrice: alloc.allocatedCostPrice,
              allocatedPurchaseOrderId: workingPurchase.id,
              allocatedPurchaseOrderNumber: workingPurchase.purchaseOrderNumber,
              allocatedAt: workingPurchase.receivedAt || nowIso,
              allocatedBy: workingPurchase.receivedBy || 'Storekeeper',
            };
            transaction.set(
              poRead.ref,
              sanitizeForFirestore({ ...updatedOrder, updatedAt: nowIso }),
              { merge: true }
            );
            committedPreOrders.push(updatedOrder);
          }
        }

        // Mark purchase received + inventoryUpdated: true atomically
        workingPurchase.inventoryUpdated = true;
        transaction.set(
          purchaseRef,
          sanitizeForFirestore({
            ...workingPurchase,
            status: 'received',
            inventoryUpdated: true,
            locationId: receivingLocId,
            syncedAt: nowIso,
          }),
          { merge: true }
        );

        // Append immutable audit log
        const auditId = `audit-po-receive-${workingPurchase.id}-${Date.now()}`;
        transaction.set(
          doc(db, 'auditLogs', auditId),
          sanitizeAuditLogForFirestore({
            id: auditId,
            timestamp: nowIso,
            staffId: workingPurchase.receivedBy || 'staff',
            staffName: workingPurchase.receivedBy || 'Authorized Staff',
            staffRole: 'Inventory_Staff',
            actionType: 'PURCHASE_RECEIVED',
            category: 'purchases',
            severity: 'success',
            summary: `Atomically received PO #${workingPurchase.purchaseOrderNumber} (${totalUnits} units) into ${receivingLocName}`,
            details: {
              targetId: workingPurchase.id,
              targetName: workingPurchase.purchaseOrderNumber,
              supplierName: workingPurchase.supplierName,
              invoiceNumber: workingPurchase.purchaseOrderNumber,
              amount: workingPurchase.grandTotal,
              quantityChange: totalUnits,
              locationId: receivingLocId,
            },
            syncedAt: nowIso,
          })
        );
      });

      // ============================================================
      // PHASE 4: MIRROR COMMITTED CLOUD STATE LOCALLY (triggerSync = false)
      // ============================================================
      if (!alreadyProcessed) {
        // 1. Products
        const updatedLocalProducts = [...StorageService.getProducts()];
        for (const cp of committedProducts) {
          const idx = updatedLocalProducts.findIndex(p => p.id === cp.productId);
          if (idx >= 0) {
            updatedLocalProducts[idx] = cp.committedProduct;
          } else {
            updatedLocalProducts.unshift(cp.committedProduct);
          }
        }
        StorageService.saveProducts(updatedLocalProducts, false);

        // 2. Branch Inventory
        for (const cp of committedProducts) {
          StorageService.saveBranchInventory(cp.committedBranch, false);
        }

        // 3. Price Changes
        if (committedPriceChanges.length > 0) {
          const localPriceChanges = StorageService.getPriceChanges();
          const mergedPriceChanges = [...committedPriceChanges, ...localPriceChanges].slice(0, 1000);
          StorageService.savePriceChanges(mergedPriceChanges, false);
        }

        // 4. Pre-Orders
        if (committedPreOrders.length > 0) {
          const localPreOrders = StorageService.getPreOrders();
          for (const cpo of committedPreOrders) {
            const idx = localPreOrders.findIndex(o => o.id === cpo.id);
            if (idx >= 0) {
              localPreOrders[idx] = cpo;
            }
          }
          StorageService.savePreOrders(localPreOrders, false);
        }

        // 5. Purchases (triggerSync = false; savePurchases dispatches mobileshop_data_updated)
        const updatedPurchases = StorageService.getPurchases();
        const poIdx = updatedPurchases.findIndex(p => p.id === workingPurchase.id);
        if (poIdx >= 0) {
          updatedPurchases[poIdx] = workingPurchase;
        } else {
          updatedPurchases.unshift(workingPurchase);
        }
        StorageService.savePurchases(updatedPurchases, false);

        // 6. Sync delivery charge to Shop Expenses (Transport & Stock Delivery)
        StorageService.syncPurchaseDeliveryExpense(workingPurchase);

        // Notify React listeners immediately for products/branch inventory updates
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('mobileshop_data_updated', {
              detail: { key: STORAGE_KEYS.PRODUCTS, timestamp: Date.now() },
            })
          );
        }
      }

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
      return { success: true, finalizedPurchase: workingPurchase };
    } catch (err: any) {
      console.error('[FirestoreSync] executeAtomicPurchaseReceive error:', err);
      return {
        success: false,
        error: err?.message || 'Failed to commit purchase receipt to Cloud Firestore.',
      };
    }
  }

  /**
   * Cloud-First Atomic Purchase Rollback (reverting a Received PO back to Confirmed / Pending / Draft).
   * Verifies live cloud stock & device_units status first (blocking rollback if any unit/IMEI was already sold or transferred),
   * then atomically decrements products (FieldValue.increment(-qty)) & branch_inventory, removes PO IMEIs,
   * marks device_units rolled_back, updates purchases/{id}, and writes an audit log.
   */
  public async executeAtomicPurchaseRollback(
    purchaseId: string,
    targetStatus: 'draft' | 'pending_approval' | 'confirmed',
    staffName: string
  ): Promise<{ success: boolean; error?: string; updatedPurchase?: PurchaseRecord }> {
    if (!FirebaseAuthService.isAuthenticated()) {
      return {
        success: false,
        error: 'Cloud authentication is required to revert a received purchase order.',
      };
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        success: false,
        error: 'Internet connection is required to rollback received stock in Cloud.',
      };
    }

    const existingPurchases = StorageService.getPurchases();
    const localTarget = existingPurchases.find(p => p.id === purchaseId);
    if (!localTarget) {
      return { success: false, error: 'Purchase order not found.' };
    }

    const nowIso = new Date().toISOString();
    const receivingLocId = (localTarget as any).locationId || StorageService.getActiveLocationId();
    const localProducts = StorageService.getProducts();

    const resolveRollbackProductId = (item: PurchaseItem): string | undefined => {
      if (item.productId && !item.productId.startsWith('prod-draft-')) {
        return item.productId;
      }
      const exact = findExactVariantMatch(localProducts, item);
      if (exact) return exact.id;

      const cleanBrand = normalizeVariantText(item.brand);
      const cleanName = normalizeVariantText(item.name);
      const cleanCat = canonicalCategory(item.category);
      const itemChild = normalizeVariantText(item.childCategory || item.variant);
      const matched = localProducts.find(p => {
        if (canonicalCategory(p.category) !== cleanCat) return false;
        if (cleanBrand && normalizeVariantText(p.brand) !== cleanBrand) return false;
        const pChild = normalizeVariantText(p.childCategory || p.variant);
        if (itemChild !== pChild) return false;
        const pName = normalizeVariantText(p.name);
        const pModel = p.model ? normalizeVariantText(p.model) : '';
        return (
          pName === cleanName ||
          pModel === cleanName ||
          (cleanBrand && pName === `${cleanBrand} ${cleanName}`.trim())
        );
      });
      return matched?.id;
    };

    interface RollbackGroup {
      productId: string;
      totalQty: number;
      imeis: Set<string>;
      itemNames: string[];
    }

    const rollbackGroupsMap = new Map<string, RollbackGroup>();
    const allPoImeis = new Set<string>();

    for (const item of localTarget.items || []) {
      const pid = resolveRollbackProductId(item);
      const qty = Math.max(0, Number(item.quantity) || 0);
      if (!pid || qty <= 0) continue;

      let group = rollbackGroupsMap.get(pid);
      if (!group) {
        group = { productId: pid, totalQty: 0, imeis: new Set<string>(), itemNames: [] };
        rollbackGroupsMap.set(pid, group);
      }
      group.totalQty += qty;
      group.itemNames.push(item.name);

      if (Array.isArray(item.imeiList)) {
        item.imeiList.forEach(im => {
          const clean = String(im || '').trim();
          if (clean) {
            group!.imeis.add(clean);
            allPoImeis.add(clean);
          }
        });
      }
      if (Array.isArray(item.imeiPairs)) {
        item.imeiPairs.forEach(pair => {
          const clean = String(pair?.imei1 || '').trim();
          if (clean) {
            group!.imeis.add(clean);
            allPoImeis.add(clean);
          }
        });
      }
    }

    const rollbackGroups = Array.from(rollbackGroupsMap.values());
    const allImeiList = Array.from(allPoImeis);

    try {
      const committedProducts: Array<{ product: Product; branch?: BranchInventory }> = [];
      let finalizedRevertedPurchase: PurchaseRecord | undefined;
      let prevCashPaidToReverse = 0;

      await runTransaction(db, async (transaction) => {
        // ============================================================
        // PHASE 1: ALL READS FIRST
        // ============================================================
        const purchaseRef = doc(db, 'purchases', purchaseId);
        const purchaseSnap = await transaction.get(purchaseRef);

        const cloudPurchase: PurchaseRecord = purchaseSnap.exists()
          ? (purchaseSnap.data() as PurchaseRecord)
          : JSON.parse(JSON.stringify(localTarget));

        const effectiveLocId = (cloudPurchase as any).locationId || receivingLocId;

        const groupReads = new Map<
          string,
          { prodRef: any; prodSnap: any; branchRef: any; branchSnap: any }
        >();
        for (const group of rollbackGroups) {
          const prodRef = doc(db, 'products', group.productId);
          const branchRef = doc(db, 'branch_inventory', `${group.productId}_${effectiveLocId}`);
          const [prodSnap, branchSnap] = await Promise.all([
            transaction.get(prodRef),
            transaction.get(branchRef),
          ]);
          groupReads.set(group.productId, { prodRef, prodSnap, branchRef, branchSnap });
        }

        const unitReads = new Map<string, { ref: any; snap: any }>();
        for (const imei of allImeiList) {
          const uRef = doc(db, 'device_units', imei);
          const uSnap = await transaction.get(uRef);
          unitReads.set(imei, { ref: uRef, snap: uSnap });
        }

        // ============================================================
        // PHASE 2: VALIDATIONS (BLOCK IF ANY UNIT OR IMEI WAS SOLD)
        // ============================================================
        committedProducts.length = 0;
        const shouldRollbackInventory =
          cloudPurchase.status === 'received' && cloudPurchase.inventoryUpdated === true;

        const productRollbacks: Array<{
          prodRef: any;
          decrementQty: number;
          nextImeiList: string[];
          nextImeiPairs: ImeiPair[];
          nextCostPrice?: number;
          branchRef: any;
          nextBranch?: BranchInventory;
        }> = [];

        if (shouldRollbackInventory) {
          // Verify every serialized device_unit is still in_stock (not sold or in_transit)
          for (const imei of allImeiList) {
            const uRead = unitReads.get(imei);
            if (uRead?.snap.exists()) {
              const uData = uRead.snap.data() as any;
              if (uData?.status === 'sold' || uData?.status === 'in_transit') {
                throw new Error(
                  `Cannot rollback PO #${cloudPurchase.purchaseOrderNumber}: IMEI "${imei}" has already been ${uData.status} in Cloud inventory.`
                );
              }
            }
          }

          for (const group of rollbackGroups) {
            const read = groupReads.get(group.productId)!;
            if (!read.prodSnap.exists()) {
              throw new Error(
                `Cannot rollback PO #${cloudPurchase.purchaseOrderNumber}: Product "${group.itemNames[0] || group.productId}" no longer exists in Cloud.`
              );
            }

            const liveProd = read.prodSnap.data() as Product;
            const liveStock = Number(liveProd.stock) || 0;
            if (liveStock < group.totalQty) {
              throw new Error(
                `Cannot rollback PO #${cloudPurchase.purchaseOrderNumber}: "${liveProd.name}" only has ${liveStock} unit(s) in Cloud stock, but PO added ${group.totalQty}. Some units were already sold.`
              );
            }

            const liveImeiList = Array.isArray(liveProd.imeiList) ? liveProd.imeiList : [];
            const liveImeiPairs = Array.isArray(liveProd.imeiPairs) ? liveProd.imeiPairs : [];
            const liveImeiSet = new Set<string>([
              ...liveImeiList.map(s => String(s).trim()),
              ...liveImeiPairs.map(p => String(p?.imei1 || '').trim()).filter(Boolean),
            ]);

            for (const imei of group.imeis) {
              if (!liveImeiSet.has(imei)) {
                throw new Error(
                  `Cannot rollback PO #${cloudPurchase.purchaseOrderNumber}: IMEI "${imei}" for "${liveProd.name}" is no longer in Cloud stock (already sold or transferred).`
                );
              }
            }

            const nextImeiList = liveImeiList.filter(im => !group.imeis.has(String(im).trim()));
            const nextImeiPairs = liveImeiPairs.filter(
              pair => !group.imeis.has(String(pair?.imei1 || '').trim())
            );
            const latestRemainingPair =
              nextImeiPairs.length > 0
                ? [...nextImeiPairs].reverse().find(p => p.costPrice !== undefined && Number(p.costPrice) >= 0)
                : undefined;
            const nextCostPrice =
              latestRemainingPair?.costPrice !== undefined
                ? Math.round(Number(latestRemainingPair.costPrice))
                : liveProd.costPrice;

            let nextBranch: BranchInventory | undefined;
            if (read.branchSnap.exists()) {
              const bData = read.branchSnap.data() as BranchInventory;
              const currOnHand = Number(bData.onHandStock) || 0;
              const currReserved = Number(bData.reservedStock) || 0;
              const nextOnHand = Math.max(0, currOnHand - group.totalQty);
              nextBranch = {
                ...bData,
                id: `${group.productId}_${effectiveLocId}`,
                productId: group.productId,
                locationId: effectiveLocId,
                onHandStock: nextOnHand,
                reservedStock: currReserved,
                availableStock: Math.max(0, nextOnHand - currReserved),
                updatedAt: nowIso,
              };
            }

            productRollbacks.push({
              prodRef: read.prodRef,
              decrementQty: group.totalQty,
              nextImeiList,
              nextImeiPairs,
              nextCostPrice,
              branchRef: read.branchRef,
              nextBranch,
            });

            committedProducts.push({
              product: {
                ...liveProd,
                stock: liveStock - group.totalQty,
                costPrice: nextCostPrice,
                imeiList: nextImeiList,
                imeiPairs: nextImeiPairs,
                updatedAt: nowIso,
              },
              branch: nextBranch,
            });
          }
        }

        // Prepare updated purchase document according to targetStatus
        const reverted: PurchaseRecord = JSON.parse(JSON.stringify(cloudPurchase));
        if (
          targetStatus === 'draft' &&
          cloudPurchase.paymentMethod === 'cash' &&
          cloudPurchase.status !== 'draft' &&
          cloudPurchase.status !== 'cancelled'
        ) {
          prevCashPaidToReverse = Math.round(Number(cloudPurchase.amountPaid) || 0);
        } else {
          prevCashPaidToReverse = 0;
        }

        reverted.status = targetStatus;
        reverted.receivedAt = undefined;
        reverted.receivedBy = undefined;
        reverted.receivingNotes = undefined;
        reverted.inventoryUpdated = false;

        if (targetStatus === 'pending_approval' || targetStatus === 'draft') {
          reverted.confirmedAt = undefined;
          reverted.confirmedBy = undefined;
          reverted.confirmedByRole = undefined;
          reverted.paymentProofUrl = undefined;
          reverted.paymentProofFileName = undefined;
        }
        if (targetStatus === 'draft') {
          reverted.submittedForApprovalAt = undefined;
          reverted.submittedBy = undefined;
          reverted.paymentStatus = 'unpaid';
          reverted.amountPaid = 0;
          reverted.balanceDue = reverted.grandTotal;
        }

        finalizedRevertedPurchase = reverted;

        // ============================================================
        // PHASE 3: ALL WRITES
        // ============================================================
        if (shouldRollbackInventory) {
          for (const pr of productRollbacks) {
            transaction.update(pr.prodRef, {
              ...sanitizeForFirestore({
                imeiList: pr.nextImeiList,
                imeiPairs: pr.nextImeiPairs,
                ...(pr.nextCostPrice !== undefined ? { costPrice: pr.nextCostPrice } : {}),
                updatedAt: nowIso,
                syncedAt: nowIso,
              }),
              stock: increment(-pr.decrementQty),
            });

            if (pr.nextBranch) {
              transaction.set(pr.branchRef, sanitizeForFirestore(pr.nextBranch), { merge: true });
            }
          }

          for (const imei of allImeiList) {
            const uRead = unitReads.get(imei);
            if (uRead?.snap.exists()) {
              transaction.set(
                uRead.ref,
                sanitizeForFirestore({
                  status: 'rolled_back',
                  rolledBackAt: nowIso,
                  rolledBackBy: staffName || 'Authorized Staff',
                  rolledBackPurchaseId: purchaseId,
                  updatedAt: nowIso,
                }),
                { merge: true }
              );
            }
          }
        }

        transaction.set(
          purchaseRef,
          sanitizeForFirestore({
            ...reverted,
            syncedAt: nowIso,
          }),
          { merge: true }
        );

        const totalRolledQty = rollbackGroups.reduce((s, g) => s + g.totalQty, 0);
        const auditId = `audit-po-revert-${purchaseId}-${Date.now()}`;
        transaction.set(
          doc(db, 'auditLogs', auditId),
          sanitizeAuditLogForFirestore({
            id: auditId,
            timestamp: nowIso,
            staffId: staffName || 'staff',
            staffName: staffName || 'Authorized Staff',
            staffRole: 'Inventory_Staff',
            actionType: 'PURCHASE_REVERTED',
            category: 'purchases',
            severity: 'warning',
            summary: `Atomically reverted PO #${reverted.purchaseOrderNumber} to ${targetStatus}${
              shouldRollbackInventory ? ` (rolled back ${totalRolledQty} unit(s) from Cloud inventory)` : ''
            }`,
            details: {
              targetId: purchaseId,
              targetName: reverted.purchaseOrderNumber,
              quantityChange: shouldRollbackInventory ? -totalRolledQty : 0,
              newValue: targetStatus,
            },
            syncedAt: nowIso,
          })
        );
      });

      // ============================================================
      // PHASE 4: MIRROR ROLLBACK LOCALLY (triggerSync = false)
      // ============================================================
      if (committedProducts.length > 0) {
        const updatedLocalProducts = [...StorageService.getProducts()];
        for (const cp of committedProducts) {
          const idx = updatedLocalProducts.findIndex(p => p.id === cp.product.id);
          if (idx >= 0) {
            updatedLocalProducts[idx] = cp.product;
          }
          if (cp.branch) {
            StorageService.saveBranchInventory(cp.branch, false);
          }
        }
        StorageService.saveProducts(updatedLocalProducts, false);
      }

      if (finalizedRevertedPurchase) {
        const updatedPurchases = StorageService.getPurchases();
        const poIdx = updatedPurchases.findIndex(p => p.id === purchaseId);
        if (poIdx >= 0) {
          updatedPurchases[poIdx] = finalizedRevertedPurchase;
        }
        StorageService.savePurchases(updatedPurchases, false);

        if (prevCashPaidToReverse > 0) {
          StorageService.recordCashTransaction(
            'in',
            prevCashPaidToReverse,
            `Reversal: Purchase Order #${finalizedRevertedPurchase.purchaseOrderNumber} reverted to Draft`,
            true,
            `tx-po-rev-${purchaseId}-${Date.now()}`,
            'expense'
          );
        }

        // Remove any auto-generated delivery expense linked to this rolled-back purchase receipt
        const currentExpenses = StorageService.getExpenses();
        const filteredExpenses = currentExpenses.filter(
          e => e.purchaseId !== purchaseId && e.id !== `exp-deliv-${purchaseId}`
        );
        if (filteredExpenses.length !== currentExpenses.length) {
          StorageService.saveExpenses(filteredExpenses, false);
          this.deleteExpense(`exp-deliv-${purchaseId}`).catch(() => {});
        }

        // Revert any Pre-Orders that were allocated to this purchase order back to 'Pending'
        const currentPreOrders = StorageService.getPreOrders();
        const revertedPreOrders: PreOrder[] = [];
        const updatedPreOrders = currentPreOrders.map(po => {
          const isLinkedToPo =
            po.allocatedPurchaseOrderId === purchaseId ||
            (po.allocatedImei && allPoImeis.has(String(po.allocatedImei).trim()));
          if (isLinkedToPo && po.status === 'Stock Arrived') {
            const revertedOrder: PreOrder = {
              ...po,
              status: 'Pending',
              allocatedImei: undefined,
              allocatedImei2: undefined,
              allocatedCostPrice: undefined,
              allocatedPurchaseOrderId: undefined,
              allocatedPurchaseOrderNumber: undefined,
              allocatedAt: undefined,
              allocatedBy: undefined,
            };
            revertedPreOrders.push(revertedOrder);
            return revertedOrder;
          }
          return po;
        });
        if (revertedPreOrders.length > 0) {
          StorageService.savePreOrders(updatedPreOrders, false);
          this.syncPreOrders(revertedPreOrders).catch(() => {});
        }
      }

      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('mobileshop_data_updated', {
            detail: { key: STORAGE_KEYS.PRODUCTS, timestamp: Date.now() },
          })
        );
      }

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
      return { success: true, updatedPurchase: finalizedRevertedPurchase };
    } catch (err: any) {
      console.error('[FirestoreSync] executeAtomicPurchaseRollback error:', err);
      return {
        success: false,
        error: err?.message || 'Failed to rollback purchase order in Cloud Firestore.',
      };
    }
  }

  // Multi-Branch Collection Pushes
  public async syncLocations(locations: StoreLocation[]): Promise<void> {
    const deletedIds = new Set(StorageService.getDeletedLocationIds());
    const valid = (locations || []).filter(l => l && l.id && !deletedIds.has(l.id));
    await this.batchWriteCollection('locations', valid, l => l.id);

    // Also sweep Firestore to purge any lingering deleted locations
    try {
      if (deletedIds.size > 0 && FirebaseAuthService.isAuthenticated()) {
        const snap = await getDocs(collection(db, 'locations'));
        const toDelete: any[] = [];
        snap.forEach(d => {
          if (deletedIds.has(d.id)) {
            toDelete.push(d.ref);
          }
        });
        if (toDelete.length > 0) {
          const CHUNK_SIZE = 450;
          for (let i = 0; i < toDelete.length; i += CHUNK_SIZE) {
            const batch = writeBatch(db);
            toDelete.slice(i, i + CHUNK_SIZE).forEach(ref => batch.delete(ref));
            await batch.commit();
          }
        }
      }
    } catch (e) {
      console.warn('[FirestoreSync] Failed to purge deleted locations from Firestore:', e);
    }
  }

  public async syncLocation(location: StoreLocation): Promise<void> {
    if (!location?.id) return;
    try {
      const docRef = doc(db, 'locations', location.id);
      await setDoc(docRef, sanitizeForFirestore({
        ...location,
        updatedAt: new Date().toISOString(),
      }), { merge: true });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing location:', err?.message || err);
    }
  }

  public async deleteLocation(id: string): Promise<void> {
    if (!id) return;
    try {
      const docRef = doc(db, 'locations', id);
      await deleteDoc(docRef);

      // Also clean up any localized branch_inventory in Firestore for this location
      try {
        const invSnap = await getDocs(query(collection(db, 'branch_inventory'), where('locationId', '==', id)));
        if (!invSnap.empty) {
          const CHUNK_SIZE = 450;
          for (let i = 0; i < invSnap.docs.length; i += CHUNK_SIZE) {
            const batch = writeBatch(db);
            invSnap.docs.slice(i, i + CHUNK_SIZE).forEach(d => batch.delete(d.ref));
            await batch.commit();
          }
        }
      } catch (invErr) {
        console.warn('[FirestoreSync] Clean branch_inventory on location delete:', invErr);
      }

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error deleting location from Firestore:', err?.message || err);
    }
  }

  public async syncBranchInventoryList(list: BranchInventory[]): Promise<void> {
    await this.batchWriteCollection('branch_inventory', list, item => item.id);
  }

  public async syncStockTransfers(transfers: StockTransfer[]): Promise<void> {
    await this.batchWriteCollection('stock_transfers', transfers, t => t.id);
  }

  public async syncStockTransfer(transfer: StockTransfer): Promise<void> {
    if (!transfer?.id) return;
    try {
      const docRef = doc(db, 'stock_transfers', transfer.id);
      await setDoc(docRef, sanitizeForFirestore(transfer), { merge: true });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing transfer:', err?.message || err);
    }
  }

  // ==========================================
  // INDIVIDUAL REAL-TIME PUSH OPERATIONS
  // ==========================================

  /**
   * Replays offline-created pending sales through the full atomic Firestore transaction (R4):
   * Performs live stock oversell check, IMEI availability check, device_units status = 'sold',
   * sequential invoice/credit numbering, customer spend/credit increments, and cash drawer entry.
   * If a pending sale fails any cloud check, it is marked syncState = 'conflict' and placed in the
   * Manager Review Queue (offlineSaleConflicts/{sale.id}) rather than overwriting cloud inventory.
   */
  private isReplayingPendingSales = false;

  public async replayPendingSales(): Promise<void> {
    if (
      this.isReplayingPendingSales ||
      !FirebaseAuthService.isAuthenticated() ||
      typeof navigator === 'undefined' ||
      !navigator.onLine
    ) {
      return;
    }
    const pendingSales = StorageService.getSales().filter(s => s && s.id && s.syncState === 'pending');
    if (pendingSales.length === 0) return;

    this.isReplayingPendingSales = true;
    try {
      for (const pendingSale of pendingSales) {
        try {
          // Reconstruct cartItems for the atomic checkout transaction (idempotency is enforced inside runTransaction)
          const localProds = StorageService.getProducts();
          const cartItems = (pendingSale.items || []).map(item => {
            const foundProd = localProds.find(p => p.id === item.productId) || ({
              id: item.productId,
              name: item.name,
              brand: item.brand || '',
              model: item.name,
              category: item.category || 'accessories',
              condition: 'brand_new',
              sku: '',
              barcode: '',
              costPrice: item.costPrice || 0,
              sellingPrice: item.unitPrice || 0,
              stock: item.quantity,
              minStockAlert: 1,
            } as Product);
            return {
              product: foundProd,
              quantity: item.quantity,
              selectedImei: item.imei,
              selectedImei2: item.imei2,
            };
          });

          const linkedCredit = StorageService.getCreditSales().find(
            cs => (pendingSale.creditSaleId && cs.id === pendingSale.creditSaleId) || cs.saleId === pendingSale.id
          );
          const linkedCustomer = pendingSale.customerId
            ? StorageService.getCustomers().find(c => c.id === pendingSale.customerId)
            : undefined;

          const res = await this.executeAtomicSaleTransaction({
            cartItems,
            sale: pendingSale,
            creditRecord: linkedCredit,
            updatedCustomer: linkedCustomer,
            preOrderId: pendingSale.preOrderId,
            isReplay: true,
          });

          if (res.success && res.cloudCommitted && res.finalizedSale) {
            const allLocal = StorageService.getSales();
            const idx = allLocal.findIndex(x => x.id === pendingSale.id);
            if (idx >= 0) {
              allLocal[idx] = { ...res.finalizedSale, syncState: 'synced', syncError: undefined };
              StorageService.saveSales(allLocal, false);
            }
            if (res.finalizedCreditRecord) {
              const allCredits = StorageService.getCreditSales();
              const crIdx = allCredits.findIndex(c => c.id === res.finalizedCreditRecord!.id);
              if (crIdx >= 0) {
                allCredits[crIdx] = res.finalizedCreditRecord;
                StorageService.saveCreditSales(allCredits, false);
              }
            }
            const remainingConflicts = StorageService.getOfflineSaleConflicts().filter(c => c.id !== pendingSale.id);
            StorageService.saveOfflineSaleConflicts(remainingConflicts);
          } else {
            const conflictReason = res.error || 'Offline sale failed cloud stock/IMEI/price validation during replay.';
            await this.queueOfflineSaleForManagerReview(pendingSale, conflictReason);
          }
        } catch (err: any) {
          const conflictReason = err?.message || 'Offline sale replay failed validation.';
          await this.queueOfflineSaleForManagerReview(pendingSale, conflictReason);
        }
      }
    } finally {
      this.isReplayingPendingSales = false;
    }
  }

  private async queueOfflineSaleForManagerReview(sale: Sale, reason: string): Promise<void> {
    const conflictedSale: Sale = {
      ...sale,
      syncState: 'conflict',
      syncError: reason,
    };
    const allLocal = StorageService.getSales();
    const idx = allLocal.findIndex(x => x.id === sale.id);
    if (idx >= 0) {
      allLocal[idx] = conflictedSale;
      StorageService.saveSales(allLocal, false);
    }
    const existingConflicts = StorageService.getOfflineSaleConflicts().filter(c => c.id !== sale.id);
    StorageService.saveOfflineSaleConflicts([conflictedSale, ...existingConflicts]);
    try {
      await setDoc(doc(db, 'offlineSaleConflicts', sale.id), sanitizeForFirestore({
        ...conflictedSale,
        flaggedAt: new Date().toISOString(),
      }), { merge: true });
    } catch {}
  }

  /**
   * Manager action 1 (Fix / Retry): Re-runs the full atomic sale transaction against current cloud stock/IMEI.
   */
  public async retryOfflineSaleConflict(sale: Sale): Promise<{ success: boolean; error?: string }> {
    const localProds = StorageService.getProducts();
    const cartItems = (sale.items || []).map(item => {
      const foundProd = localProds.find(p => p.id === item.productId) || ({
        id: item.productId,
        name: item.name,
        brand: item.brand || '',
        model: item.name,
        category: item.category || 'accessories',
        condition: 'brand_new',
        sku: '',
        barcode: '',
        costPrice: item.costPrice || 0,
        sellingPrice: item.unitPrice || 0,
        stock: Math.max(item.quantity, 1),
        minStockAlert: 1,
      } as Product);
      return {
        product: { ...foundProd, stock: Math.max(foundProd.stock || 0, item.quantity) },
        quantity: item.quantity,
        selectedImei: item.imei,
        selectedImei2: item.imei2,
      };
    });

    const linkedCredit = StorageService.getCreditSales().find(
      cs => (sale.creditSaleId && cs.id === sale.creditSaleId) || cs.saleId === sale.id
    );
    const linkedCustomer = sale.customerId
      ? StorageService.getCustomers().find(c => c.id === sale.customerId)
      : undefined;

    const res = await this.executeAtomicSaleTransaction({
      cartItems,
      sale,
      creditRecord: linkedCredit,
      updatedCustomer: linkedCustomer,
      preOrderId: sale.preOrderId,
      isReplay: true,
    });

    if (res.success && res.cloudCommitted && res.finalizedSale) {
      const allLocal = StorageService.getSales();
      const idx = allLocal.findIndex(x => x.id === sale.id);
      if (idx >= 0) {
        allLocal[idx] = { ...res.finalizedSale, syncState: 'synced', syncError: undefined };
      } else {
        allLocal.unshift({ ...res.finalizedSale, syncState: 'synced', syncError: undefined });
      }
      StorageService.saveSales(allLocal, false);
      StorageService.saveOfflineSaleConflicts(
        StorageService.getOfflineSaleConflicts().filter(c => c.id !== sale.id)
      );
      try {
        await deleteDoc(doc(db, 'offlineSaleConflicts', sale.id));
      } catch {}
      return { success: true };
    }

    return {
      success: false,
      error: res.error || 'Cloud validation still failed. Check product stock or use Force Accept.',
    };
  }

  /**
   * Manager action 2 (Accept / Force Commit): Approves a conflicted offline sale when the item already physically left the store.
   * Checks which side-effects were already committed vs missing, commits all remaining effects
   * (product stock + imeiPairs, branch_inventory, device_units, cashDrawer + shift entry, creditSales, customers, preOrders)
   * in a single atomic transaction, and logs any negative stock / IMEI shortages as explicit discrepancies
   * in stockAdjustments and auditLogs instead of silently hiding them behind 0 clamping.
   */
  public async forceAcceptOfflineSaleConflict(
    sale: Sale,
    resolvedBy: string
  ): Promise<{ success: boolean; error?: string; discrepancyCount?: number }> {
    try {
      const nowIso = new Date().toISOString();
      const saleLocId = sale.locationId || StorageService.getActiveLocationId();
      const loc = StorageService.getLocations().find(l => l.id === saleLocId);
      const locCode = ((loc?.code || saleLocId || 'MAIN').replace(/[^A-Za-z0-9]/g, '') || 'MAIN').toUpperCase();
      const yyyymmdd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Yangon' })
        .format(new Date())
        .replace(/-/g, '');

      // Compute cash inflow tender for this sale (full cash, split cash portion, or credit cash down payment)
      let cashAmt = 0;
      if (sale.paymentMethod === 'cash') {
        cashAmt = sale.amountPaid || sale.grandTotal || 0;
      } else if (sale.paymentDetails?.cashAmount) {
        cashAmt = sale.paymentDetails.cashAmount;
      } else if (
        sale.paymentMethod === 'credit' &&
        sale.paymentDetails?.downPaymentMethod === 'cash' &&
        sale.paymentDetails?.downPayment
      ) {
        cashAmt = sale.paymentDetails.downPayment;
      }
      const roundedCashAmt = Math.max(0, Math.round(Number(cashAmt) || 0));

      const isCreditSale = Boolean(
        sale.paymentMethod === 'credit' || sale.isCreditSale || sale.creditSaleId
      );
      const localLinkedCredit = StorageService.getCreditSales().find(
        cs => (sale.creditSaleId && cs.id === sale.creditSaleId) || cs.saleId === sale.id
      );
      const creditId = localLinkedCredit?.id || sale.creditSaleId || (isCreditSale ? `credit-${sale.id}` : undefined);

      const saleItems = Array.isArray(sale.items) ? sale.items : [];
      const distinctProductIds = Array.from(new Set(saleItems.map(i => i.productId).filter(Boolean)));
      const allSaleImeis = Array.from(
        new Set(saleItems.flatMap(i => [i.imei, i.imei2].filter(Boolean) as string[]))
      );

      let committedDiscrepancyCount = 0;
      let committedEffectsSummary: Record<string, boolean> = {};
      let finalizedAcceptedSale: Sale = {
        ...sale,
        locationId: saleLocId,
        syncState: 'synced',
        syncError: undefined,
      };
      let committedCreditToSaveLocally: CreditSaleRecord | undefined;
      let newlyCommittedCashTxEntry: any = null;
      const committedProductsForLocal: Product[] = [];

      await runTransaction(db, async (tx) => {
        // --- PHASE 1: ALL FIRESTORE READS FIRST ---
        const saleDocRef = doc(db, 'sales', sale.id);
        const existingSaleSnap = await tx.get(saleDocRef);

        const prodSnaps = new Map<string, any>();
        const branchSnaps = new Map<string, any>();
        const adjSnaps = new Map<string, any>();
        for (const pid of distinctProductIds) {
          prodSnaps.set(pid, await tx.get(doc(db, 'products', pid)));
          branchSnaps.set(pid, await tx.get(doc(db, 'branch_inventory', `${pid}_${saleLocId}`)));
          adjSnaps.set(pid, await tx.get(doc(db, 'stockAdjustments', `adj-conflict-${sale.id}-${pid}`)));
        }

        const deviceSnaps = new Map<string, any>();
        for (const imei of allSaleImeis) {
          deviceSnaps.set(imei, await tx.get(doc(db, 'device_units', imei)));
        }

        let creditRef: any = null;
        let creditSnap: any = null;
        if (creditId) {
          creditRef = doc(db, 'creditSales', creditId);
          creditSnap = await tx.get(creditRef);
        }

        let preOrderRef: any = null;
        let preOrderSnap: any = null;
        if (sale.preOrderId) {
          preOrderRef = doc(db, 'preOrders', sale.preOrderId);
          preOrderSnap = await tx.get(preOrderRef);
        }

        let custRef: any = null;
        let custSnap: any = null;
        if (sale.customerId) {
          custRef = doc(db, 'customers', sale.customerId);
          custSnap = await tx.get(custRef);
        }

        const localDrawer = StorageService.getCashDrawer();
        const drawerRef = doc(db, 'cashDrawer', 'current');
        const drawerSnap = roundedCashAmt > 0 ? await tx.get(drawerRef) : null;
        const liveDrawer =
          drawerSnap && drawerSnap.exists() ? (drawerSnap.data() as CashDrawerRecord) : undefined;
        const activeShiftId = liveDrawer?.id || localDrawer.id || `shift-${yyyymmdd}`;
        const txEntryId = `tx-sale-${sale.id}`;
        const shiftEntryRef = doc(db, 'cashDrawerShifts', activeShiftId, 'entries', txEntryId);
        const shiftEntrySnap = roundedCashAmt > 0 ? await tx.get(shiftEntryRef) : null;

        // --- PHASE 2: INSPECT WHAT IS ALREADY COMMITTED VS MISSING ---
        const existingSaleData: any = existingSaleSnap.exists() ? existingSaleSnap.data() : null;
        const priorEffects: Record<string, boolean> = existingSaleData?.conflictAppliedEffects || {};
        // If existingSaleSnap exists without conflictResolutionMode, it was committed via normal atomic checkout
        const wasCommittedViaNormalCheckout = Boolean(
          existingSaleData && !existingSaleData.conflictResolutionMode && existingSaleData.syncState === 'synced'
        );

        const needProductDeduction = !wasCommittedViaNormalCheckout && !priorEffects.products && !existingSaleSnap.exists();
        const needBranchDeduction = !wasCommittedViaNormalCheckout && !priorEffects.branchInventory;
        const needCustomerUpdate = Boolean(custRef && !wasCommittedViaNormalCheckout && !priorEffects.customer);
        const needCreditWrite = Boolean(creditRef && !creditSnap?.exists() && !wasCommittedViaNormalCheckout && !priorEffects.credit);
        const needPreOrderUpdate = Boolean(
          preOrderRef &&
            preOrderSnap?.exists() &&
            preOrderSnap.data()?.status !== 'Completed' &&
            !wasCommittedViaNormalCheckout &&
            !priorEffects.preOrder
        );

        const existingDrawerTxs = Array.isArray(liveDrawer?.transactions) ? liveDrawer!.transactions : [];
        const cashAlreadyBooked = Boolean(
          wasCommittedViaNormalCheckout ||
            priorEffects.cashDrawer ||
            shiftEntrySnap?.exists() ||
            existingDrawerTxs.some((t: any) => t.id === txEntryId)
        );
        const needCashDrawerWrite = roundedCashAmt > 0 && !cashAlreadyBooked;

        // --- PHASE 3: DETECT DISCREPANCIES & PREPARE ALL MISSING WRITES ---
        const discrepancies: Array<{
          productId: string;
          productName: string;
          locationId: string;
          soldQty: number;
          availableCloudStock: number;
          productShortageQty: number;
          availableBranchStock: number;
          branchShortageQty: number;
          missingProductImeis: string[];
          conflictingDeviceUnits: Array<{ imei: string; existingStatus: string; existingInvoiceId?: string }>;
        }> = [];

        const productUpdatesToWrite: Array<{ ref: any; payload: any; updatedProd: Product }> = [];
        const branchUpdatesToWrite: Array<{ ref: any; payload: any }> = [];
        const deviceUpdatesToWrite: Array<{ ref: any; payload: any }> = [];
        const discrepancyAdjustmentsToWrite: Array<{ ref: any; payload: StockAdjustment & Record<string, any> }> = [];

        for (const pid of distinctProductIds) {
          const itemsOfProd = saleItems.filter(i => i.productId === pid);
          const qtySold = itemsOfProd.reduce((s, i) => s + (Number(i.quantity) || 1), 0);
          const usedImeis = itemsOfProd.map(i => i.imei).filter(Boolean) as string[];
          const usedImei2s = itemsOfProd.map(i => i.imei2).filter(Boolean) as string[];
          const soldImeisForProd = Array.from(new Set([...usedImeis, ...usedImei2s]));
          const prodName = itemsOfProd[0]?.name || pid;

          const pSnap = prodSnaps.get(pid);
          const liveProd = pSnap?.exists() ? (pSnap.data() as Product) : undefined;
          const bSnap = branchSnaps.get(pid);
          const liveBranch = bSnap?.exists() ? (bSnap.data() as BranchInventory) : undefined;

          const currentProdStock = liveProd ? Number(liveProd.stock || 0) : 0;
          const productShortageQty = needProductDeduction
            ? Math.max(0, qtySold - Math.max(0, currentProdStock))
            : 0;

          const currentBranchOnHand = liveBranch
            ? Number(liveBranch.onHandStock ?? 0)
            : liveProd
              ? currentProdStock
              : 0;
          const branchShortageQty = needBranchDeduction
            ? Math.max(0, qtySold - Math.max(0, currentBranchOnHand))
            : 0;

          // Check missing/already-sold IMEIs on product & device_units
          const missingProductImeis: string[] = [];
          const conflictingDeviceUnits: Array<{ imei: string; existingStatus: string; existingInvoiceId?: string }> = [];

          if (liveProd) {
            for (const imei of usedImeis) {
              const hasImei =
                liveProd.imeiList?.includes(imei) ||
                liveProd.imeiPairs?.some(p => p.imei1 === imei);
              if (!hasImei && needProductDeduction) {
                missingProductImeis.push(imei);
              }
            }
            for (const imei2 of usedImei2s) {
              const hasImei2 =
                liveProd.imeiList?.includes(imei2) ||
                liveProd.imeiPairs?.some(p => p.imei2 === imei2);
              if (!hasImei2 && needProductDeduction) {
                missingProductImeis.push(imei2);
              }
            }
          } else if (soldImeisForProd.length > 0 && needProductDeduction) {
            missingProductImeis.push(...soldImeisForProd);
          }

          for (const imei of soldImeisForProd) {
            const devSnap = deviceSnaps.get(imei);
            const liveDev = devSnap?.exists() ? devSnap.data() : undefined;
            const alreadyMarkedForThisSale = Boolean(
              liveDev && liveDev.status === 'sold' && liveDev.soldInvoiceId === sale.id
            );
            if (!alreadyMarkedForThisSale && !wasCommittedViaNormalCheckout && !priorEffects.deviceUnits) {
              let conflictPrevInvoice: string | undefined;
              if (liveDev && liveDev.status && liveDev.status !== 'in_stock') {
                conflictingDeviceUnits.push({
                  imei,
                  existingStatus: liveDev.status,
                  existingInvoiceId: liveDev.soldInvoiceId || liveDev.activeTransferId || undefined,
                });
                if (liveDev.soldInvoiceId) {
                  conflictPrevInvoice = liveDev.soldInvoiceId;
                }
              }
              deviceUpdatesToWrite.push({
                ref: doc(db, 'device_units', imei),
                payload: sanitizeForFirestore({
                  imei,
                  productId: pid,
                  currentLocationId: saleLocId,
                  status: 'sold',
                  soldInvoiceId: sale.id,
                  soldAt: sale.date || nowIso,
                  updatedAt: nowIso,
                  ...(conflictPrevInvoice ? { conflictPreviousSoldInvoiceId: conflictPrevInvoice } : {}),
                }),
              });
            }
          }

          if (
            productShortageQty > 0 ||
            branchShortageQty > 0 ||
            !liveProd ||
            missingProductImeis.length > 0 ||
            conflictingDeviceUnits.length > 0
          ) {
            discrepancies.push({
              productId: pid,
              productName: liveProd?.name || prodName,
              locationId: saleLocId,
              soldQty: qtySold,
              availableCloudStock: currentProdStock,
              productShortageQty,
              availableBranchStock: currentBranchOnHand,
              branchShortageQty,
              missingProductImeis,
              conflictingDeviceUnits,
            });

            const existingAdjSnap = adjSnaps.get(pid);
            if (existingAdjSnap && !existingAdjSnap.exists()) {
              const discNotesParts: string[] = [
                `Offline Sale Conflict Force-Accepted (#${sale.invoiceNumber}) by ${resolvedBy}.`,
                `Sold ${qtySold} unit(s); cloud stock was ${currentProdStock} (shortage: ${productShortageQty}).`,
              ];
              if (branchShortageQty > 0) {
                discNotesParts.push(
                  `Branch (${saleLocId}) stock was ${currentBranchOnHand} (shortage: ${branchShortageQty}).`
                );
              }
              if (missingProductImeis.length > 0) {
                discNotesParts.push(`Missing/already-consumed IMEIs: ${missingProductImeis.join(', ')}.`);
              }
              if (conflictingDeviceUnits.length > 0) {
                discNotesParts.push(
                  `Device ledger conflicts: ${conflictingDeviceUnits
                    .map(c => `${c.imei} was ${c.existingStatus}${c.existingInvoiceId ? ` (${c.existingInvoiceId})` : ''}`)
                    .join('; ')}.`
                );
              }
              discrepancyAdjustmentsToWrite.push({
                ref: doc(db, 'stockAdjustments', `adj-conflict-${sale.id}-${pid}`),
                payload: sanitizeForFirestore({
                  id: `adj-conflict-${sale.id}-${pid}`,
                  productId: pid,
                  productName: liveProd?.name || prodName,
                  type: 'reduce',
                  quantityChange: -qtySold,
                  previousStock: currentProdStock,
                  newStock: Math.max(0, currentProdStock - qtySold),
                  shortageQty: productShortageQty,
                  branchShortageQty,
                  locationId: saleLocId,
                  reason: 'correction',
                  reasonNotes: discNotesParts.join(' '),
                  timestamp: nowIso,
                  adjustedBy: resolvedBy,
                  ...(soldImeisForProd.length > 0 ? { imeiList: soldImeisForProd } : {}),
                }) as any,
              });
            }
          }

          if (needProductDeduction && liveProd) {
            const newStock = Math.max(0, currentProdStock - qtySold);
            const nextImeis = Array.isArray(liveProd.imeiList)
              ? liveProd.imeiList.filter(im => !soldImeisForProd.includes(im))
              : undefined;
            const nextImeiPairs = Array.isArray(liveProd.imeiPairs)
              ? liveProd.imeiPairs.filter(
                  p => !usedImeis.includes(p.imei1) && (!p.imei2 || !usedImei2s.includes(p.imei2))
                )
              : undefined;
            const latestRemainingPair =
              nextImeiPairs && nextImeiPairs.length > 0
                ? [...nextImeiPairs].reverse().find(p => p.costPrice !== undefined && Number(p.costPrice) >= 0)
                : undefined;

            const updatedProd: Product = {
              ...liveProd,
              stock: newStock,
              ...(latestRemainingPair?.costPrice !== undefined
                ? { costPrice: Math.round(Number(latestRemainingPair.costPrice)) }
                : {}),
              ...(nextImeis !== undefined ? { imeiList: nextImeis } : {}),
              ...(nextImeiPairs !== undefined ? { imeiPairs: nextImeiPairs } : {}),
              updatedAt: nowIso,
            };
            committedProductsForLocal.push(updatedProd);
            productUpdatesToWrite.push({
              ref: doc(db, 'products', pid),
              updatedProd,
              payload: sanitizeForFirestore({
                stock: newStock,
                ...(latestRemainingPair?.costPrice !== undefined
                  ? { costPrice: Math.round(Number(latestRemainingPair.costPrice)) }
                  : {}),
                ...(nextImeis !== undefined ? { imeiList: nextImeis } : {}),
                ...(nextImeiPairs !== undefined ? { imeiPairs: nextImeiPairs } : {}),
                updatedAt: nowIso,
                lastModifiedAt: nowIso,
              }),
            });
          }

          if (needBranchDeduction) {
            const currentReserved = liveBranch?.reservedStock ?? 0;
            const newBranchOnHand = Math.max(0, currentBranchOnHand - qtySold);
            const newBranchAvail = Math.max(0, newBranchOnHand - currentReserved);
            branchUpdatesToWrite.push({
              ref: doc(db, 'branch_inventory', `${pid}_${saleLocId}`),
              payload: sanitizeForFirestore({
                id: `${pid}_${saleLocId}`,
                productId: pid,
                locationId: saleLocId,
                onHandStock: newBranchOnHand,
                reservedStock: currentReserved,
                availableStock: newBranchAvail,
                minThreshold: liveBranch?.minThreshold || liveProd?.minStockAlert || 2,
                localSellingPrice: liveBranch?.localSellingPrice || liveProd?.sellingPrice || 0,
                updatedAt: nowIso,
              }),
            });
          }
        }

        // --- PHASE 4: EXECUTE ALL ATOMIC WRITES ---
        for (const pUpd of productUpdatesToWrite) {
          tx.update(pUpd.ref, pUpd.payload);
        }
        for (const bUpd of branchUpdatesToWrite) {
          tx.set(bUpd.ref, bUpd.payload, { merge: true });
        }
        for (const dUpd of deviceUpdatesToWrite) {
          tx.set(dUpd.ref, dUpd.payload, { merge: true });
        }
        for (const adjUpd of discrepancyAdjustmentsToWrite) {
          tx.set(adjUpd.ref, adjUpd.payload);
        }

        // Credit sale creation (if missing)
        let resolvedCreditRecord: CreditSaleRecord | undefined = localLinkedCredit;
        if (isCreditSale && creditId) {
          if (!resolvedCreditRecord) {
            const downPayment = Math.round(Number(sale.paymentDetails?.downPayment || 0));
            const principalCredit = Math.max(0, Math.round(Number(sale.grandTotal || 0)) - downPayment);
            const dueDate =
              sale.paymentDetails?.dueDate ||
              toMmtDateString(new Date(Date.now() + 30 * 24 * 60 * 60 * 1000));
            resolvedCreditRecord = {
              id: creditId,
              creditNumber: sale.creditSaleNumber || `CRD-${locCode}-${yyyymmdd}-${sale.id.slice(-4).toUpperCase()}`,
              saleId: sale.id,
              invoiceNumber: sale.invoiceNumber,
              customerId: sale.customerId || '',
              customerName: sale.customerName || 'Walk-in Credit Customer',
              customerPhone: sale.customerPhone || '',
              customerAddress: sale.customerAddress,
              totalSaleAmount: Math.round(Number(sale.grandTotal || 0)),
              downPayment,
              downPaymentMethod: sale.paymentDetails?.downPaymentMethod || 'cash',
              downPaymentDetails: {
                transactionRef: sale.paymentDetails?.transactionRef,
                accountName: sale.paymentDetails?.accountName,
              },
              principalCreditAmount: principalCredit,
              interestRatePercent: 0,
              interestAmount: 0,
              totalPayable: principalCredit,
              totalPaid: downPayment,
              remainingBalance: principalCredit,
              startDate: sale.date || nowIso,
              dueDate,
              termDays: sale.paymentDetails?.termDays || 30,
              installmentCount: sale.paymentDetails?.installmentCount || 1,
              installmentFrequency: 'monthly',
              installments: [
                {
                  installmentNumber: 1,
                  dueDate,
                  amountDue: principalCredit,
                  amountPaid: 0,
                  status: 'pending',
                },
              ],
              status: downPayment > 0 ? 'partially_paid' : 'active',
              repayments: [],
              guarantorName: sale.paymentDetails?.guarantorName,
              guarantorPhone: sale.paymentDetails?.guarantorPhone,
              guarantorNrc: sale.paymentDetails?.guarantorNrc,
              itemsSummary: saleItems.map(i => `${i.quantity}x ${i.name}`).join(', '),
              items: saleItems,
              imeis: allSaleImeis,
              createdBy: sale.soldBy || 'Cashier',
              createdAt: sale.date || nowIso,
              approvedBy: resolvedBy,
              approvedAt: nowIso,
              notes: sale.notes,
            };
          }
          if (needCreditWrite && creditRef && resolvedCreditRecord) {
            committedCreditToSaveLocally = resolvedCreditRecord;
            tx.set(
              creditRef,
              sanitizeForFirestore({
                ...resolvedCreditRecord,
                conflictResolvedBy: resolvedBy,
                conflictResolvedAt: nowIso,
                syncedAt: nowIso,
              })
            );
          }
          finalizedAcceptedSale.creditSaleId = resolvedCreditRecord.id;
          finalizedAcceptedSale.creditSaleNumber = resolvedCreditRecord.creditNumber;
        }

        // Pre-Order completion (if linked and still pending)
        if (needPreOrderUpdate && preOrderRef) {
          tx.update(
            preOrderRef,
            sanitizeForFirestore({
              status: 'Completed',
              fulfilledDate: nowIso,
              fulfilledSaleId: sale.id,
              fulfilledInvoiceNumber: sale.invoiceNumber,
              fulfilledBy: sale.soldBy || 'Cashier',
              updatedAt: nowIso,
            })
          );
        }

        // Customer totals & outstanding credit balance update (if not already applied)
        if (needCustomerUpdate && custRef) {
          const pointsDelta = (sale.pointsEarned || 0) - (sale.pointsRedeemed || 0);
          const creditDelta = needCreditWrite && resolvedCreditRecord
            ? Math.round(Number(resolvedCreditRecord.remainingBalance || 0))
            : 0;
          if (custSnap && custSnap.exists()) {
            const liveCust = custSnap.data() as Customer;
            const newLoyalty = Math.max(0, (liveCust.loyaltyPoints || 0) + pointsDelta);
            const newCreditBal = Math.max(0, (liveCust.outstandingCreditBalance || 0) + creditDelta);
            tx.update(custRef, {
              totalSpent: increment(Math.round(Number(sale.grandTotal || 0))),
              totalVisits: increment(1),
              loyaltyPoints: newLoyalty,
              ...(creditDelta > 0 ? { outstandingCreditBalance: newCreditBal } : {}),
              updatedAt: nowIso,
            });
          } else {
            tx.set(
              custRef,
              sanitizeForFirestore({
                id: sale.customerId,
                name: sale.customerName || 'Customer',
                phone: sale.customerPhone || '',
                address: sale.customerAddress || '',
                totalSpent: Math.round(Number(sale.grandTotal || 0)),
                totalVisits: 1,
                loyaltyPoints: Math.max(0, pointsDelta),
                ...(creditDelta > 0 ? { outstandingCreditBalance: creditDelta } : {}),
                createdAt: nowIso.slice(0, 10),
                updatedAt: nowIso,
              }),
              { merge: true }
            );
          }
        }

        // Cash drawer + immutable per-shift entry (if cash involved and not yet booked)
        if (needCashDrawerWrite) {
          const cashierId = sale.soldById || sale.soldBy || 'cashier';
          const terminalId = StorageService.getTerminalId();
          const txEntry = {
            id: txEntryId,
            timestamp: sale.date || nowIso,
            type: 'in' as const,
            entryType: 'sale' as const,
            description: resolvedCreditRecord
              ? `Credit Down Payment #${resolvedCreditRecord.creditNumber} (${sale.customerName}) [Accepted Conflict]`
              : `POS Invoice #${sale.invoiceNumber} (${sale.customerName}) [Accepted Conflict]`,
            amount: roundedCashAmt,
            cashierId,
            terminalId,
          };
          newlyCommittedCashTxEntry = txEntry;

          tx.set(
            shiftEntryRef,
            sanitizeForFirestore({
              ...txEntry,
              shiftId: activeShiftId,
              locationId: saleLocId,
              updatedAt: nowIso,
            })
          );

          if (liveDrawer) {
            tx.update(drawerRef, {
              cashSales: increment(roundedCashAmt),
              expectedInDrawer: increment(roundedCashAmt),
              totalCashIn: increment(roundedCashAmt),
              transactions: arrayUnion(sanitizeForFirestore(txEntry)),
              syncedAt: nowIso,
            });
          } else {
            const openingFloat = Math.round(Number(localDrawer.openingFloat || localDrawer.openingBalance || 0));
            tx.set(
              drawerRef,
              sanitizeForFirestore({
                id: activeShiftId,
                date: localDrawer.date || nowIso.slice(0, 10),
                openedAt: localDrawer.openedAt || nowIso,
                openedBy: localDrawer.openedBy || sale.soldBy || 'Cashier',
                status: 'open',
                openingFloat,
                cashSales: roundedCashAmt,
                cashInManual: [],
                cashOutManual: [],
                totalCashIn: roundedCashAmt,
                totalCashOut: 0,
                expectedInDrawer: openingFloat + roundedCashAmt,
                transactions: [txEntry],
                syncedAt: nowIso,
              }),
              { merge: true }
            );
          }
        }

        const mergedEffects: Record<string, boolean> = {
          products: Boolean(priorEffects.products || wasCommittedViaNormalCheckout || !existingSaleSnap.exists()),
          branchInventory: Boolean(priorEffects.branchInventory || wasCommittedViaNormalCheckout || needBranchDeduction),
          deviceUnits: Boolean(priorEffects.deviceUnits || wasCommittedViaNormalCheckout || allSaleImeis.length > 0),
          cashDrawer: Boolean(priorEffects.cashDrawer || wasCommittedViaNormalCheckout || cashAlreadyBooked || needCashDrawerWrite),
          credit: Boolean(priorEffects.credit || wasCommittedViaNormalCheckout || (isCreditSale && (creditSnap?.exists() || needCreditWrite))),
          customer: Boolean(priorEffects.customer || wasCommittedViaNormalCheckout || (sale.customerId && needCustomerUpdate)),
          preOrder: Boolean(priorEffects.preOrder || wasCommittedViaNormalCheckout || (sale.preOrderId && (preOrderSnap?.data()?.status === 'Completed' || needPreOrderUpdate))),
          complete: true,
        };
        committedEffectsSummary = {
          newlyCommittedProducts: needProductDeduction,
          newlyCommittedBranchInventory: needBranchDeduction,
          newlyCommittedDeviceUnits: deviceUpdatesToWrite.length > 0,
          newlyCommittedCashDrawer: needCashDrawerWrite,
          newlyCommittedCredit: needCreditWrite,
          newlyCommittedCustomer: needCustomerUpdate,
          newlyCommittedPreOrder: needPreOrderUpdate,
        };

        const mergedDiscrepancies = [
          ...(Array.isArray(existingSaleData?.conflictDiscrepancies) ? existingSaleData.conflictDiscrepancies : []),
          ...discrepancies,
        ];
        committedDiscrepancyCount = mergedDiscrepancies.length;

        const salePayload: any = sanitizeForFirestore({
          ...finalizedAcceptedSale,
          archived: finalizedAcceptedSale.status === 'voided' ? true : Boolean(finalizedAcceptedSale.archived),
          locationId: saleLocId,
          conflictResolutionMode: existingSaleData?.conflictResolutionMode || 'force_accepted',
          conflictResolvedBy: existingSaleData?.conflictResolvedBy || resolvedBy,
          conflictResolvedAt: existingSaleData?.conflictResolvedAt || nowIso,
          hasStockDiscrepancy: mergedDiscrepancies.length > 0,
          conflictDiscrepancies: mergedDiscrepancies,
          conflictAppliedEffects: mergedEffects,
          syncedAt: nowIso,
        });

        if (!existingSaleSnap.exists()) {
          tx.set(saleDocRef, salePayload);
        } else {
          tx.set(saleDocRef, salePayload, { merge: true });
        }

        tx.delete(doc(db, 'offlineSaleConflicts', sale.id));

        const totalShortageUnits = discrepancies.reduce(
          (sum, d) => sum + d.productShortageQty + d.branchShortageQty,
          0
        );
        const auditId = `audit-conflict-accept-${sale.id}-${Date.now()}`;
        tx.set(
          doc(db, 'auditLogs', auditId),
          sanitizeAuditLogForFirestore({
            id: auditId,
            timestamp: nowIso,
            staffId: resolvedBy,
            staffName: resolvedBy,
            staffRole: 'Manager',
            actionType: 'OFFLINE_SALE_CONFLICT_ACCEPTED',
            category: 'sales',
            severity: 'warning',
            summary:
              discrepancies.length > 0
                ? `Force-accepted offline sale #${sale.invoiceNumber} (${Math.round(sale.grandTotal).toLocaleString()} Ks) with ${discrepancies.length} stock/IMEI discrepancy record(s)`
                : `Accepted offline conflicted sale #${sale.invoiceNumber} (${Math.round(sale.grandTotal).toLocaleString()} Ks)`,
            details: {
              targetId: sale.id,
              invoiceNumber: sale.invoiceNumber,
              paymentMethod: sale.paymentMethod,
              amount: Math.round(sale.grandTotal || 0),
              variance: totalShortageUnits > 0 ? -totalShortageUnits : 0,
              notes:
                discrepancies.length > 0
                  ? `Stock/IMEI discrepancies recorded explicitly (not hidden): ${discrepancies
                      .map(
                        d =>
                          `${d.productName} (sold=${d.soldQty}, cloud=${d.availableCloudStock}, short=${d.productShortageQty}, branchShort=${d.branchShortageQty})`
                      )
                      .join('; ')}`
                  : 'All stock, branch, IMEI, tender, and customer effects verified.',
              metadata: {
                previousConflictReason: sale.syncError || '',
                priorAppliedEffects: priorEffects,
                newlyCommittedEffects: committedEffectsSummary,
                discrepancies,
                totalShortageUnits,
              },
            },
          })
        );
      });

      // Mirror committed cloud updates locally without triggering redundant pushes
      if (committedProductsForLocal.length > 0) {
        const localProds = StorageService.getProducts();
        for (const up of committedProductsForLocal) {
          const pIdx = localProds.findIndex(p => p.id === up.id);
          if (pIdx >= 0) {
            localProds[pIdx] = up;
          }
        }
        StorageService.saveProducts(localProds, false);
      }

      if (committedEffectsSummary.newlyCommittedBranchInventory) {
        for (const pid of distinctProductIds) {
          const qtySold = saleItems
            .filter(i => i.productId === pid)
            .reduce((s, i) => s + (Number(i.quantity) || 1), 0);
          try {
            StorageService.updateBranchStock(pid, saleLocId, -qtySold, 0, false);
          } catch {}
        }
      }

      if (committedCreditToSaveLocally) {
        StorageService.saveCreditSale(committedCreditToSaveLocally, false);
      }

      if (newlyCommittedCashTxEntry) {
        try {
          StorageService.recordCashTransaction(
            'sale_cash',
            roundedCashAmt,
            newlyCommittedCashTxEntry.description,
            false,
            newlyCommittedCashTxEntry.id
          );
        } catch {}
      }

      const allLocal = StorageService.getSales();
      const idx = allLocal.findIndex(x => x.id === sale.id);
      if (idx >= 0) {
        allLocal[idx] = finalizedAcceptedSale;
      } else {
        allLocal.unshift(finalizedAcceptedSale);
      }
      StorageService.saveSales(allLocal, false);
      StorageService.saveOfflineSaleConflicts(
        StorageService.getOfflineSaleConflicts().filter(c => c.id !== sale.id)
      );

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
      return { success: true, discrepancyCount: committedDiscrepancyCount };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to accept offline sale conflict.' };
    }
  }

  /**
   * Manager action 3 (Void): Atomically voids a conflicted offline sale in Firestore,
   * optionally records customer payment refund / cash drawer reversal in the same transaction,
   * writes an immutable audit log, and ONLY clears local records if Firestore commit succeeds.
   */
  public async voidOfflineSaleConflict(
    sale: Sale,
    reason: string,
    resolvedBy: string,
    options?: {
      customerPaidAndRefunded?: boolean;
      refundAmount?: number;
      refundMethod?: string;
      refundReference?: string;
    }
  ): Promise<{ success: boolean; error?: string; cashRefundRecorded?: boolean }> {
    if (!FirebaseAuthService.isAuthenticated() || typeof navigator === 'undefined' || !navigator.onLine) {
      return {
        success: false,
        error: 'Cloud connection and Manager/Owner authentication are required to void an offline sale conflict.',
      };
    }

    const trimmedReason = (reason || '').trim();
    if (!trimmedReason) {
      return {
        success: false,
        error: 'Please provide a reason before voiding this offline sale conflict.',
      };
    }

    try {
      const nowIso = new Date().toISOString();
      const saleLocId = sale.locationId || StorageService.getActiveLocationId();
      const yyyymmdd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Yangon' })
        .format(new Date())
        .replace(/-/g, '');

      // Default collected amount on this offline sale (cash, split, digital, or credit down payment)
      let defaultPaidAmt = 0;
      if (sale.paymentMethod === 'credit') {
        defaultPaidAmt = Number(sale.paymentDetails?.downPayment || sale.amountPaid || 0);
      } else {
        defaultPaidAmt = Number(sale.amountPaid || sale.grandTotal || 0);
      }

      const customerPaidAndRefunded = Boolean(options?.customerPaidAndRefunded);
      const requestedRefundAmount = customerPaidAndRefunded
        ? Math.max(0, Math.round(Number(options?.refundAmount ?? defaultPaidAmt) || 0))
        : 0;
      const refundMethod = (
        options?.refundMethod ||
        (sale.paymentMethod === 'credit'
          ? sale.paymentDetails?.downPaymentMethod || 'cash'
          : sale.paymentMethod === 'split'
            ? 'cash'
            : sale.paymentMethod || 'cash')
      ).toLowerCase();
      const refundReference = (options?.refundReference || '').trim();

      const saleTxEntryId = `tx-sale-${sale.id}`;
      const voidTxEntryId = `tx-void-conflict-${sale.id}`;
      let cashRefundRecorded = false;
      let recordedCashOutAmount = 0;
      let recordedCashOutDescription = '';

      await runTransaction(db, async (tx) => {
        // --- PHASE 1: ALL FIRESTORE READS FIRST ---
        const saleDocRef = doc(db, 'sales', sale.id);
        const existingSaleSnap = await tx.get(saleDocRef);

        const conflictDocRef = doc(db, 'offlineSaleConflicts', sale.id);
        await tx.get(conflictDocRef);

        const localDrawer = StorageService.getCashDrawer();
        const drawerRef = doc(db, 'cashDrawer', 'current');
        const drawerSnap = await tx.get(drawerRef);
        const liveDrawer = drawerSnap.exists() ? (drawerSnap.data() as CashDrawerRecord) : undefined;
        const activeShiftId = liveDrawer?.id || localDrawer.id || `shift-${yyyymmdd}`;

        const saleShiftEntryRef = doc(db, 'cashDrawerShifts', activeShiftId, 'entries', saleTxEntryId);
        const saleShiftEntrySnap = await tx.get(saleShiftEntryRef);

        const voidShiftEntryRef = doc(db, 'cashDrawerShifts', activeShiftId, 'entries', voidTxEntryId);
        const voidShiftEntrySnap = await tx.get(voidShiftEntryRef);

        const creditId = sale.creditSaleId;
        const creditRef = creditId ? doc(db, 'creditSales', creditId) : null;
        const creditSnap = creditRef ? await tx.get(creditRef) : null;

        // --- PHASE 2: SAFETY VALIDATIONS ---
        if (existingSaleSnap.exists()) {
          const existingSaleData = existingSaleSnap.data() as Sale;
          if (existingSaleData.syncState === 'synced' && (existingSaleData as any).status !== 'voided') {
            throw new Error(
              `Invoice #${sale.invoiceNumber} is already committed in cloud sales. Please use Return / Refund instead of Void.`
            );
          }
        }

        const existingDrawerTxs = Array.isArray(liveDrawer?.transactions) ? liveDrawer!.transactions : [];
        const saleBookedInCloudDrawer = Boolean(
          saleShiftEntrySnap.exists() || existingDrawerTxs.some((t: any) => t.id === saleTxEntryId)
        );
        const voidRefundAlreadyBooked = Boolean(
          voidShiftEntrySnap.exists() || existingDrawerTxs.some((t: any) => t.id === voidTxEntryId)
        );

        // Determine if cash drawer payout / reversal must be recorded in cloud
        let cashOutAmount = 0;
        if (customerPaidAndRefunded && requestedRefundAmount > 0 && refundMethod === 'cash') {
          cashOutAmount = requestedRefundAmount;
        } else if (!customerPaidAndRefunded && saleBookedInCloudDrawer) {
          // Reverse any stale cloud cash-in entry for this voided sale
          const bookedEntry = existingDrawerTxs.find((t: any) => t.id === saleTxEntryId);
          cashOutAmount = Math.max(0, Math.round(Number(bookedEntry?.amount ?? saleShiftEntrySnap.data()?.amount ?? 0)));
        }

        const shouldWriteCashOut = cashOutAmount > 0 && !voidRefundAlreadyBooked;

        // --- PHASE 3: ALL ATOMIC WRITES ---
        tx.delete(conflictDocRef);

        // Remove any un-committed orphan credit record if one somehow existed for this voided conflict
        if (creditRef && creditSnap?.exists() && !existingSaleSnap.exists()) {
          tx.delete(creditRef);
        }

        if (shouldWriteCashOut) {
          const description = customerPaidAndRefunded
            ? `Voided Offline Conflict Refund #${sale.invoiceNumber} (${sale.customerName}): ${trimmedReason}`
            : `Reversal for Voided Offline Conflict #${sale.invoiceNumber} (${sale.customerName})`;
          const terminalId = StorageService.getTerminalId();
          const txEntry = {
            id: voidTxEntryId,
            timestamp: nowIso,
            type: 'out' as const,
            entryType: 'refund' as const,
            description,
            amount: cashOutAmount,
            cashierId: resolvedBy,
            terminalId,
          };
          const manualOutItem = {
            reason: description,
            amount: cashOutAmount,
            time: nowIso,
            entryType: 'refund' as const,
            cashierId: resolvedBy,
            terminalId,
          };

          tx.set(
            voidShiftEntryRef,
            sanitizeForFirestore({
              ...txEntry,
              shiftId: activeShiftId,
              locationId: saleLocId,
              saleId: sale.id,
              invoiceNumber: sale.invoiceNumber,
              updatedAt: nowIso,
            })
          );

          if (liveDrawer) {
            tx.update(drawerRef, {
              totalCashOut: increment(cashOutAmount),
              expectedInDrawer: increment(-cashOutAmount),
              cashOutManual: arrayUnion(sanitizeForFirestore(manualOutItem)),
              transactions: arrayUnion(sanitizeForFirestore(txEntry)),
              lastSyncedAt: nowIso,
            });
          } else {
            const openingFloat = Math.round(Number(localDrawer.openingFloat || localDrawer.openingBalance || 0));
            tx.set(
              drawerRef,
              sanitizeForFirestore({
                id: activeShiftId,
                date: localDrawer.date || nowIso.slice(0, 10),
                openedAt: localDrawer.openedAt || nowIso,
                openedBy: localDrawer.openedBy || resolvedBy,
                status: 'open',
                openingFloat,
                cashSales: 0,
                cashInManual: [],
                cashOutManual: [manualOutItem],
                totalCashIn: 0,
                totalCashOut: cashOutAmount,
                expectedInDrawer: openingFloat - cashOutAmount,
                transactions: [txEntry],
                lastSyncedAt: nowIso,
              }),
              { merge: true }
            );
          }

          cashRefundRecorded = true;
          recordedCashOutAmount = cashOutAmount;
          recordedCashOutDescription = description;
        }

        const auditId = `audit-conflict-void-${sale.id}-${Date.now()}`;
        tx.set(
          doc(db, 'auditLogs', auditId),
          sanitizeAuditLogForFirestore({
            id: auditId,
            timestamp: nowIso,
            staffId: resolvedBy,
            staffName: resolvedBy,
            staffRole: 'Manager',
            actionType: 'OFFLINE_SALE_CONFLICT_VOIDED',
            category: 'sales',
            severity: 'warning',
            summary:
              customerPaidAndRefunded && requestedRefundAmount > 0
                ? `Voided offline conflicted sale #${sale.invoiceNumber} & recorded ${requestedRefundAmount.toLocaleString()} Ks (${refundMethod.toUpperCase()}) customer refund: ${trimmedReason}`
                : `Voided offline conflicted sale #${sale.invoiceNumber}: ${trimmedReason}`,
            details: {
              targetId: sale.id,
              invoiceNumber: sale.invoiceNumber,
              amount: requestedRefundAmount > 0 ? requestedRefundAmount : Math.round(Number(sale.grandTotal || 0)),
              paymentMethod: customerPaidAndRefunded ? refundMethod : sale.paymentMethod,
              reason: trimmedReason,
              notes: refundReference ? `Refund Ref: ${refundReference}` : undefined,
              metadata: {
                previousConflictReason: sale.syncError || '',
                voidReason: trimmedReason,
                customerPaidAndRefunded,
                refundAmount: requestedRefundAmount,
                refundMethod: customerPaidAndRefunded ? refundMethod : null,
                refundReference: refundReference || null,
                cashDrawerRefundRecorded: shouldWriteCashOut,
                saleWasBookedInCloudDrawer: saleBookedInCloudDrawer,
              },
            },
          })
        );
      });

      // --- PHASE 4: LOCAL CLEANUP ONLY AFTER CLOUD TRANSACTION SUCCEEDS ---
      const allLocalSales = StorageService.getSales().filter(x => x.id !== sale.id);
      StorageService.saveSales(allLocalSales, false);
      StorageService.saveOfflineSaleConflicts(
        StorageService.getOfflineSaleConflicts().filter(c => c.id !== sale.id)
      );

      // Clean up any orphaned local credit sale record linked to this voided conflict
      const localCredits = StorageService.getCreditSales();
      const filteredCredits = localCredits.filter(
        cs => cs.saleId !== sale.id && (!sale.creditSaleId || cs.id !== sale.creditSaleId)
      );
      if (filteredCredits.length !== localCredits.length) {
        StorageService.saveCreditSales(filteredCredits, false);
      }

      // Mirror cloud cash-out refund locally, or remove un-synced local offline cash-in entry if no cash refund was booked
      if (cashRefundRecorded && recordedCashOutAmount > 0) {
        try {
          StorageService.recordCashTransaction(
            'out',
            recordedCashOutAmount,
            recordedCashOutDescription,
            false,
            voidTxEntryId,
            'refund'
          );
        } catch {}
      } else {
        try {
          const localDrawer = StorageService.getCashDrawer();
          const staleLocalSaleTx = (localDrawer.transactions || []).find(t => t.id === saleTxEntryId);
          if (staleLocalSaleTx && staleLocalSaleTx.type === 'in') {
            const amt = Math.round(Number(staleLocalSaleTx.amount || 0));
            const updatedDrawer: CashDrawerRecord = {
              ...localDrawer,
              cashSales: Math.max(0, Math.round((localDrawer.cashSales || 0) - amt)),
              totalCashIn: Math.max(0, Math.round((localDrawer.totalCashIn || 0) - amt)),
              expectedInDrawer: Math.round((localDrawer.expectedInDrawer || 0) - amt),
              transactions: (localDrawer.transactions || []).filter(t => t.id !== saleTxEntryId),
            };
            StorageService.saveCashDrawer(updatedDrawer, false);
          }
        } catch {}
      }

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
      return { success: true, cashRefundRecorded };
    } catch (err: any) {
      console.error('[FirestoreSync] voidOfflineSaleConflict failed:', err);
      return {
        success: false,
        error: err?.message || 'Failed to void offline sale conflict in Firestore. Local record was preserved.',
      };
    }
  }

  public async replayPendingOfflineRefunds(): Promise<void> {
    if (!FirebaseAuthService.isAuthenticated() || typeof navigator === 'undefined' || !navigator.onLine) {
      return;
    }
    const queuedRefunds = StorageService.getPendingOfflineRefunds();
    if (queuedRefunds.length === 0) return;

    for (const refundParams of queuedRefunds) {
      const res = await this.executeAtomicRefundTransaction(refundParams);
      if (res.success) {
        StorageService.dequeuePendingOfflineRefund(refundParams.saleId);
      }
    }
  }

  public async syncSale(sale: Sale): Promise<void> {
    if (!sale?.id) return;
    if (sale.syncState === 'pending') {
      await this.replayPendingSales();
      return;
    }
    if (sale.syncState === 'conflict') {
      return;
    }
    try {
      const docRef = doc(db, 'sales', sale.id);
      const syncedSale: Sale = {
        ...sale,
        archived: sale.status === 'voided' ? true : Boolean(sale.archived),
        syncState: 'synced',
      };
      await setDoc(docRef, sanitizeForFirestore({
        ...syncedSale,
        syncedAt: new Date().toISOString(),
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing sale:', err?.message || err);
    }
  }

  public async syncSales(sales: Sale[]): Promise<void> {
    const MOCK_IDS = new Set(['sale-1', 'sale-2', 'sale-3', 'sale-4', 'sale-5', 'sale-6']);
    const hasPending = sales.some(s => s && s.syncState === 'pending');
    // Never batch-write unverified offline pending/conflict sales directly to Firestore without atomic validation
    const cleanSales = sales
      .filter(
        s =>
          s &&
          !MOCK_IDS.has(s.id) &&
          !s.soldBy?.includes('Ko Min Thu') &&
          s.syncState !== 'pending' &&
          s.syncState !== 'conflict'
      )
      .map(s => ({
        ...s,
        archived: s.status === 'voided' ? true : Boolean(s.archived),
      }));
    if (cleanSales.length > 0) {
      await this.batchWriteCollection('sales', cleanSales, s => s.id);
    }
    if (hasPending) {
      await this.replayPendingSales();
    }
  }

  public async deleteSale(id: string): Promise<void> {
    if (!id) return;
    try {
      const nowIso = new Date().toISOString();
      const docRef = doc(db, 'sales', id);
      await setDoc(docRef, sanitizeForFirestore({
        status: 'voided',
        archived: true,
        voidedAt: nowIso,
        syncedAt: nowIso,
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error voiding sale:', err?.message || err);
    }
  }

  public async deleteSales(ids: string[]): Promise<void> {
    const validIds = Array.from(new Set((ids || []).filter((id): id is string => Boolean(id))));
    if (validIds.length === 0) return;
    try {
      const nowIso = new Date().toISOString();
      const CHUNK_SIZE = 450;
      for (let i = 0; i < validIds.length; i += CHUNK_SIZE) {
        const chunk = validIds.slice(i, i + CHUNK_SIZE);
        const batch = writeBatch(db);
        for (const id of chunk) {
          batch.set(doc(db, 'sales', id), sanitizeForFirestore({
            status: 'voided',
            archived: true,
            voidedAt: nowIso,
            syncedAt: nowIso,
          }), { merge: true });
        }
        await batch.commit();
      }
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error voiding sales batch:', err?.message || err);
    }
  }

  public async syncCreditSales(creditSales: CreditSaleRecord[]): Promise<void> {
    await this.batchWriteCollection('creditSales', creditSales, cs => cs.id);
  }

  public async syncPurchase(purchase: PurchaseRecord): Promise<void> {
    if (!purchase?.id) return;
    try {
      const docRef = doc(db, 'purchases', purchase.id);
      await setDoc(docRef, sanitizeForFirestore({
        ...purchase,
        syncedAt: new Date().toISOString(),
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing purchase:', err?.message || err);
    }
  }

  public async syncPurchases(purchases: PurchaseRecord[]): Promise<void> {
    await this.batchWriteCollection('purchases', purchases, p => p.id);
  }

  public async deletePurchase(id: string): Promise<void> {
    if (!id) return;
    try {
      const docRef = doc(db, 'purchases', id);
      await deleteDoc(docRef);
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error deleting purchase:', err?.message || err);
    }
  }

  public async syncCustomer(customer: Customer): Promise<void> {
    if (!customer?.id) return;
    try {
      const docRef = doc(db, 'customers', customer.id);
      await setDoc(docRef, sanitizeForFirestore({
        ...customer,
        syncedAt: new Date().toISOString(),
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing customer:', err?.message || err);
    }
  }

  public async syncCustomers(customers: Customer[]): Promise<void> {
    await this.batchWriteCollection('customers', customers, c => c.id);
  }

  public async deleteCustomer(id: string): Promise<void> {
    if (!id) return;
    try {
      await deleteDoc(doc(db, 'customers', id));
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error deleting customer:', err?.message || err);
    }
  }

  public async syncExpense(expense: ExpenseRecord): Promise<void> {
    if (!expense?.id) return;
    try {
      const docRef = doc(db, 'expenses', expense.id);
      await setDoc(docRef, sanitizeForFirestore({
        ...expense,
        syncedAt: new Date().toISOString(),
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing expense:', err?.message || err);
    }
  }

  public async syncExpenses(expenses: ExpenseRecord[]): Promise<void> {
    await this.batchWriteCollection('expenses', expenses, e => e.id);
  }

  public async deleteExpense(id: string): Promise<void> {
    if (!id) return;
    try {
      const docRef = doc(db, 'expenses', id);
      await deleteDoc(docRef);
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error deleting expense:', err?.message || err);
    }
  }

  public async syncExpenseCategories(categories: ExpenseCategoryItem[]): Promise<void> {
    try {
      const docRef = doc(db, 'expenseCategories', 'global');
      await setDoc(docRef, sanitizeForFirestore({
        categories,
        lastSyncedAt: new Date().toISOString(),
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing expense categories:', err?.message || err);
    }
  }

  public async syncProduct(product: Product): Promise<void> {
    if (!product?.id) return;
    try {
      const nowIso = new Date().toISOString();
      const docRef = doc(db, 'products', product.id);
      const existingSnap = await getDoc(docRef);

      if (existingSnap.exists()) {
        // R5: Exclude inventory fields (stock, imeiList, imeiPairs, quarantinedStock, quarantinedImeis) from catalog edits
        // so renaming or repricing a product never overwrites cloud stock or resurrects sold IMEIs
        const {
          stock: _stock,
          imeiList: _imeiList,
          imeiPairs: _imeiPairs,
          quarantinedStock: _quarantinedStock,
          quarantinedImeis: _quarantinedImeis,
          ...catalogFields
        } = product;
        await setDoc(docRef, sanitizeForFirestore({
          ...catalogFields,
          archived: false,
          syncedAt: nowIso,
        }), { merge: true });
      } else {
        // Brand-new product creation initializes initial stock and IMEIs
        await setDoc(docRef, sanitizeForFirestore({
          ...product,
          archived: false,
          syncedAt: nowIso,
        }), { merge: true });
      }

      // Item 10: Only sync quarantinedImeis to device_units on generic product edits; never overwrite activeImeis to 'in_stock' here so concurrently sold IMEIs are never flipped back to 'in_stock'
      const quarantinedImeis = Array.isArray(product.quarantinedImeis) ? product.quarantinedImeis.filter(Boolean) : [];
      if (quarantinedImeis.length > 0) {
        const activeLocId = StorageService.getActiveLocationId();
        const activeLocName = StorageService.getLocations().find(l => l.id === activeLocId)?.name || 'Main Store';
        const batch = writeBatch(db);
        let ops = 0;
        for (const qImei of quarantinedImeis.slice(0, 100)) {
          const cleanQImei = String(qImei).trim();
          if (!cleanQImei) continue;
          batch.set(doc(db, 'device_units', cleanQImei), sanitizeForFirestore({
            imei: cleanQImei,
            productId: product.id,
            productName: product.name,
            brand: product.brand || '',
            category: product.category || '',
            status: 'quarantined',
            locationId: activeLocId,
            locationName: activeLocName,
            updatedAt: nowIso,
          }), { merge: true });
          ops++;
        }
        if (ops > 0) {
          await batch.commit().catch(() => {});
        }
      }

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing product:', err?.message || err);
    }
  }

  public async syncProductPrice(productId: string, sellingPrice: number, costPrice?: number): Promise<void> {
    if (!productId) return;
    try {
      const docRef = doc(db, 'products', productId);
      const nowIso = new Date().toISOString();
      await setDoc(docRef, sanitizeForFirestore({
        sellingPrice: Math.round(Number(sellingPrice) || 0),
        ...(costPrice !== undefined ? { costPrice: Math.round(Number(costPrice) || 0) } : {}),
        updatedAt: nowIso,
        syncedAt: nowIso,
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing product price:', err?.message || err);
    }
  }

  public async syncProducts(products: Product[]): Promise<void> {
    const deletedIds = new Set(StorageService.getDeletedProductIds());
    const clean = (products || []).filter(p => p && p.id && !isMockProduct(p) && !deletedIds.has(p.id));
    await this.batchWriteCollection('products', clean, p => p.id);

    // Also sweep Firestore to purge any lingering deleted products
    try {
      if (deletedIds.size > 0 && FirebaseAuthService.isAuthenticated()) {
        const snap = await getDocs(collection(db, 'products'));
        const toDelete: any[] = [];
        snap.forEach(d => {
          if (deletedIds.has(d.id) && !(d.data() as any)?.archived) {
            toDelete.push(d.ref);
          }
        });
        if (toDelete.length > 0) {
          const nowIso = new Date().toISOString();
          const CHUNK_SIZE = 450;
          for (let i = 0; i < toDelete.length; i += CHUNK_SIZE) {
            const batch = writeBatch(db);
            toDelete.slice(i, i + CHUNK_SIZE).forEach(ref => batch.set(ref, { archived: true, deletedAt: nowIso }, { merge: true }));
            await batch.commit();
          }
        }
      }
    } catch (e) {
      console.warn('[FirestoreSync] Failed to archive deleted products in Firestore:', e);
    }
  }

  public async deleteProduct(id: string): Promise<void> {
    if (!id) return;
    try {
      const docRef = doc(db, 'products', id);
      await setDoc(docRef, sanitizeForFirestore({
        id,
        archived: true,
        deletedAt: new Date().toISOString(),
        syncedAt: new Date().toISOString(),
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error archiving deleted product:', err?.message || err);
    }
  }

  public isCurrentUserOwner(): boolean {
    const currentFbUser = FirebaseAuthService.getFirebaseUser();
    const isBootstrapOwner =
      (currentFbUser?.email || '').toLowerCase() === 'phonemyatpaing950@gmail.com' &&
      currentFbUser?.emailVerified === true;
    if (isBootstrapOwner) return true;
    const activeRole = StorageService.getSettings()?.currentStaffRole;
    return activeRole === 'Owner';
  }

  public isCurrentUserManagerOrOwner(): boolean {
    if (this.isCurrentUserOwner()) return true;
    const activeRole = StorageService.getSettings()?.currentStaffRole;
    return activeRole === 'Manager' || activeRole === 'Owner';
  }

  /**
   * Reads the Owner-only `/private_secrets/vault` document directly from Firestore.
   * Never writes secrets to browser localStorage.
   */
  public async fetchOwnerSecretsVault(): Promise<OwnerSecretsVault | null> {
    if (!FirebaseAuthService.hasFirebaseSession() || !this.isCurrentUserOwner()) {
      return null;
    }
    try {
      const vaultSnap = await getDoc(doc(db, 'private_secrets', 'vault'));
      const existingVault: OwnerSecretsVault = vaultSnap.exists()
        ? sanitizeOwnerSecretsVault(vaultSnap.data() as OwnerSecretsVault)
        : { customSecrets: [] };

      // If legacy secrets still exist in settings/global, migrate & scrub them now
      try {
        const settingsSnap = await getDoc(doc(db, 'settings', 'global'));
        if (settingsSnap.exists() && hasLegacySecretsInSettings(settingsSnap.data())) {
          const migrated = await this.migrateLegacySecretsToOwnerVault(settingsSnap.data());
          if (migrated) {
            const refreshedSnap = await getDoc(doc(db, 'private_secrets', 'vault'));
            if (refreshedSnap.exists()) {
              return sanitizeOwnerSecretsVault(refreshedSnap.data() as OwnerSecretsVault);
            }
          }
        }
      } catch {
        // Ignore non-fatal legacy check failure
      }

      return existingVault;
    } catch (err: any) {
      console.warn('[FirestoreSync] Error reading Owner secrets vault:', err?.message || err);
      throw err;
    }
  }

  /**
   * Saves sensitive integration secrets strictly to `/private_secrets/vault` (Owner-only)
   * and scrubs any residual legacy secret fields from `settings/global`.
   */
  public async saveOwnerSecretsVault(vault: OwnerSecretsVault): Promise<void> {
    if (!this.isCurrentUserOwner()) {
      throw new Error('Only the Store Owner can modify the Secrets Vault.');
    }
    const currentFbUser = FirebaseAuthService.getFirebaseUser();
    const sanitized = sanitizeOwnerSecretsVault({
      ...vault,
      updatedAt: new Date().toISOString(),
      updatedBy: currentFbUser?.email || StorageService.getSettings()?.currentStaffName || 'Owner',
    });

    await setDoc(doc(db, 'private_secrets', 'vault'), sanitizeForFirestore(sanitized));
    await this.scrubLegacySecretsFromGlobalSettings().catch(() => {});
    this.updateStatus({ lastSyncedAt: new Date(), error: null });
  }

  /**
   * One-time Owner migration: copies any legacy secrets from `settings/global` into
   * `/private_secrets/vault` (preserving existing vault values) and removes them from `settings/global`.
   */
  public async migrateLegacySecretsToOwnerVault(rawRemoteSettings?: any): Promise<boolean> {
    if (!FirebaseAuthService.hasFirebaseSession() || !this.isCurrentUserOwner()) {
      return false;
    }
    try {
      let sourceSettings = rawRemoteSettings;
      if (!sourceSettings) {
        const snap = await getDoc(doc(db, 'settings', 'global'));
        if (!snap.exists()) return false;
        sourceSettings = snap.data();
      }
      if (!hasLegacySecretsInSettings(sourceSettings)) {
        return false;
      }

      const legacyVault = extractLegacySecretsFromSettings(sourceSettings);
      const vaultRef = doc(db, 'private_secrets', 'vault');
      const existingSnap = await getDoc(vaultRef);
      const existingVault: OwnerSecretsVault = existingSnap.exists()
        ? sanitizeOwnerSecretsVault(existingSnap.data() as OwnerSecretsVault)
        : {};

      const mergedCustomMap = new Map<string, any>();
      (legacyVault.customSecrets || []).forEach((item) => mergedCustomMap.set(item.id, item));
      (existingVault.customSecrets || []).forEach((item) => mergedCustomMap.set(item.id, item));

      const mergedVault = sanitizeOwnerSecretsVault({
        fbPageId: existingVault.fbPageId || legacyVault.fbPageId || '',
        fbPageAccessToken: existingVault.fbPageAccessToken || legacyVault.fbPageAccessToken || '',
        telegramBotToken: existingVault.telegramBotToken || legacyVault.telegramBotToken || '',
        telegramChatId: existingVault.telegramChatId || legacyVault.telegramChatId || '',
        telegramSecretToken: existingVault.telegramSecretToken || legacyVault.telegramSecretToken || '',
        customWebhookUrl: existingVault.customWebhookUrl || legacyVault.customWebhookUrl || '',
        customWebhookSecret: existingVault.customWebhookSecret || legacyVault.customWebhookSecret || '',
        customSecrets: Array.from(mergedCustomMap.values()),
        updatedAt: new Date().toISOString(),
        updatedBy: FirebaseAuthService.getFirebaseUser()?.email || 'Owner',
        migratedFromGlobalSettingsAt: existingVault.migratedFromGlobalSettingsAt || new Date().toISOString(),
      });

      await setDoc(vaultRef, sanitizeForFirestore(mergedVault));
      await this.scrubLegacySecretsFromGlobalSettings();
      return true;
    } catch (err: any) {
      console.warn('[FirestoreSync] Legacy secrets migration notice:', err?.message || err);
      return false;
    }
  }

  private async scrubLegacySecretsFromGlobalSettings(): Promise<void> {
    const docRef = doc(db, 'settings', 'global');
    await updateDoc(docRef, {
      'secrets.openAiApiKey': deleteField(),
      'secrets.geminiApiKey': deleteField(),
      'secrets.fbPageAccessToken': deleteField(),
      'secrets.telegramBotToken': deleteField(),
      'secrets.telegramChatId': deleteField(),
      'secrets.telegramSecretToken': deleteField(),
      'secrets.customWebhookUrl': deleteField(),
      'secrets.customWebhookSecret': deleteField(),
      'secrets.customSecrets': deleteField(),
      'socialMediaConfig.pageAccessToken': deleteField(),
    });
  }

  public async syncSettings(settings: ShopSettings): Promise<void> {
    try {
      const currentRole = settings.currentStaffRole || StorageService.getSettings()?.currentStaffRole;
      if (currentRole && currentRole !== 'Owner' && currentRole !== 'Manager') {
        return;
      }

      const cleanSettings = stripSensitiveSecretsFromSettings({ ...settings });
      // Strip terminal-local session staff identifiers before syncing store-wide global settings
      delete (cleanSettings as any).currentStaffId;
      delete (cleanSettings as any).currentStaffName;
      delete (cleanSettings as any).currentStaffRole;

      const docRef = doc(db, 'settings', 'global');
      await setDoc(docRef, sanitizeForFirestore({
        ...cleanSettings,
        lastSyncedAt: new Date().toISOString(),
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing settings:', err?.message || err);
    }
  }

  public async syncSupplier(supplier: Supplier): Promise<void> {
    if (!supplier?.id) return;
    try {
      const docRef = doc(db, 'suppliers', supplier.id);
      await setDoc(docRef, sanitizeForFirestore({
        ...supplier,
        syncedAt: new Date().toISOString(),
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing supplier:', err?.message || err);
    }
  }

  public async syncSuppliers(suppliers: Supplier[]): Promise<void> {
    await this.batchWriteCollection('suppliers', suppliers, s => s.id);
  }

  public async deleteSupplier(id: string): Promise<void> {
    if (!id) return;
    try {
      await deleteDoc(doc(db, 'suppliers', id));
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error deleting supplier:', err?.message || err);
    }
  }

  /**
   * One-time and continuous cloud migration (R3):
   * Converts any leftover plaintext pin/password or weak hash on /staffUsers documents to salted PBKDF2-SHA256
   * and explicitly removes pin and password from Firestore via deleteField().
   */
  public async migrateStaffPlaintextCredentials(): Promise<void> {
    if (!FirebaseAuthService.isAuthenticated()) return;
    const currentRole = StorageService.getSettings()?.currentStaffRole;
    if (currentRole !== 'Owner') return;
    try {
      const snap = await getDocs(collection(db, 'staffUsers'));
      for (const d of snap.docs) {
        const data = d.data() as any;
        if (!data || isMockStaffUser(data)) continue;
        const hasPlaintext = data.pin !== undefined || data.password !== undefined;
        const needsPbkdf2 = !data.credentialHash || !String(data.credentialHash).startsWith('pbkdf2_') || !data.credentialSalt;

        if (hasPlaintext || needsPbkdf2) {
          const rawSecret = String(data.password || data.pin || '').trim();
          const updatePayload: Record<string, any> = {
            pin: deleteField(),
            password: deleteField(),
            updatedAt: new Date().toISOString(),
          };
          if (rawSecret) {
            const pbkdf2 = await FirebaseAuthService.derivePbkdf2Hash(rawSecret, data.credentialSalt, data.credentialIterations);
            updatePayload.credentialHash = pbkdf2.credentialHash;
            updatePayload.credentialSalt = pbkdf2.credentialSalt;
            updatePayload.credentialIterations = pbkdf2.credentialIterations;
          }
          await updateDoc(d.ref, updatePayload).catch(() => {});
        }

        if (data.firebaseUid && data.role) {
          await setDoc(doc(db, 'staffAccess', data.firebaseUid), {
            uid: data.firebaseUid,
            staffId: data.id || d.id,
            username: data.username || '',
            name: data.name || '',
            role: data.role,
            email: data.email || '',
            active: data.active !== false,
            updatedAt: new Date().toISOString(),
          }, { merge: true }).catch(() => {});
        }
      }
    } catch (err) {
      console.warn('[FirestoreSync] migrateStaffPlaintextCredentials notice:', err);
    }
  }

  public async syncStaffUsers(staff: StaffUser[]): Promise<void> {
    const cleanStaff: StaffUser[] = [];
    for (const u of staff) {
      if (!u || isMockStaffUser(u)) continue;
      let credentialHash = u.credentialHash;
      let credentialSalt = u.credentialSalt;
      let credentialIterations = u.credentialIterations;
      const rawCred = (u.password || u.pin || '').trim();
      if (rawCred && (!credentialHash || !credentialHash.startsWith('pbkdf2_') || !credentialSalt)) {
        const pbkdf2 = await FirebaseAuthService.derivePbkdf2Hash(rawCred, credentialSalt, credentialIterations);
        credentialHash = pbkdf2.credentialHash;
        credentialSalt = pbkdf2.credentialSalt;
        credentialIterations = pbkdf2.credentialIterations;
      }
      const sanitizedUser: Record<string, any> = {
        ...u,
        ...(credentialHash ? { credentialHash } : {}),
        ...(credentialSalt ? { credentialSalt } : {}),
        ...(credentialIterations ? { credentialIterations } : {}),
      };
      delete sanitizedUser.password;
      delete sanitizedUser.pin;
      cleanStaff.push(sanitizedUser as StaffUser);
    }
    await this.batchWriteCollection('staffUsers', cleanStaff, u => u.id);

    // R3: Explicitly remove any existing pin/password fields on Firestore documents via deleteField()
    for (const u of cleanStaff) {
      try {
        await updateDoc(doc(db, 'staffUsers', u.id), {
          pin: deleteField(),
          password: deleteField(),
        });
        if (u.firebaseUid) {
          await setDoc(doc(db, 'staffAccess', u.firebaseUid), {
            uid: u.firebaseUid,
            staffId: u.id,
            username: u.username,
            name: u.name,
            role: u.role,
            email: u.email || FirebaseAuthService.getAuthEmail(u),
            active: u.active !== false,
            updatedAt: new Date().toISOString(),
          }, { merge: true });
        }
      } catch {}
    }
  }

  /**
   * Fetches all registered staff users directly from Firestore /staffUsers
   * and merges them into local StorageService.
   */
  public async fetchStaffUsersFromFirestore(): Promise<StaffUser[]> {
    try {
      const snap = await getDocs(collection(db, 'staffUsers'));
      const localMap = new Map(StorageService.getStaffUsers().map(u => [u.id, u]));
      const remoteStaff: StaffUser[] = [];
      snap.forEach(d => {
        const data = d.data() as StaffUser;
        if (data && !isMockStaffUser(data)) {
          const staffId = data.id || d.id;
          const existingLocal = localMap.get(staffId);
          remoteStaff.push({
            ...data,
            id: staffId,
            active: data.active !== false,
            pin: '',
            password: undefined,
            credentialHash: data.credentialHash || existingLocal?.credentialHash,
            credentialSalt: data.credentialSalt || existingLocal?.credentialSalt,
            credentialIterations: data.credentialIterations || existingLocal?.credentialIterations,
          });
        }
      });
      if (remoteStaff.length > 0) {
        const local = StorageService.getStaffUsers();
        const merged = [...local];
        remoteStaff.forEach(r => {
          const idx = merged.findIndex(m => m.id === r.id);
          if (idx >= 0) merged[idx] = { ...merged[idx], ...r, pin: '', password: undefined };
          else merged.push(r);
        });
        const cleanMerged = merged.filter(u => !isMockStaffUser(u));
        StorageService.saveStaffUsers(cleanMerged, true);
        return cleanMerged;
      }
    } catch (err: any) {
      console.warn('[FirestoreSync] fetchStaffUsersFromFirestore notice:', err?.message || err);
    }
    return StorageService.getStaffUsers();
  }

  /**
   * Looks up a staff user in Firestore by username, email, phone number, or document ID.
   */
  public async findStaffUserInFirestore(identifier: string): Promise<StaffUser | null> {
    const cleanId = (identifier || '').trim().toLowerCase();
    if (!cleanId) return null;
    const cleanDigits = cleanId.replace(/\D/g, '');

    try {
      const snap = await getDocs(collection(db, 'staffUsers'));
      for (const d of snap.docs) {
        const u = d.data() as StaffUser;
        if (!u || isMockStaffUser(u)) continue;

        const docId = (d.id || '').trim().toLowerCase();
        const uId = (u.id || '').trim().toLowerCase();
        const uName = (u.username || '').trim().toLowerCase();
        const fullName = (u.name || '').trim().toLowerCase();
        const uEmail = (u.email || '').trim().toLowerCase();
        const uPhoneDigits = (u.phone || '').replace(/\D/g, '');

        if (
          docId === cleanId ||
          uId === cleanId ||
          uName === cleanId ||
          fullName === cleanId ||
          uEmail === cleanId ||
          (cleanDigits.length >= 6 && uPhoneDigits.endsWith(cleanDigits))
        ) {
          const userObj: StaffUser = {
            id: u.id || d.id,
            username: u.username || (cleanId.includes('@') ? cleanId.split('@')[0] : cleanId),
            name: u.name || 'Store Staff',
            role: (u.role as StaffRole) || 'Cashier',
            phone: u.phone || '',
            email: u.email || (cleanId.includes('@') ? cleanId : undefined),
            pin: '',
            password: undefined,
            credentialHash: u.credentialHash,
            credentialSalt: u.credentialSalt,
            credentialIterations: u.credentialIterations,
            firebaseUid: u.firebaseUid,
            active: u.active !== false,
            avatarColor: u.avatarColor || (u.role === 'Owner' ? 'bg-purple-600' : 'bg-emerald-600'),
            customPermissions: u.customPermissions,
            restrictWorkingHours: u.role === 'Owner' ? false : Boolean(u.restrictWorkingHours),
            workStartTime: u.workStartTime,
            workEndTime: u.workEndTime,
          };
          return userObj;
        }
      }
    } catch (err: any) {
      console.warn('[FirestoreSync] findStaffUserInFirestore notice:', err?.message || err);
    }
    return null;
  }

  /**
   * Fetches fresh, real-time staff document from Firestore by document ID
   * to ensure credentials and PIN hash are 100% current.
   */
  public async getFreshStaffUser(userId: string): Promise<StaffUser | null> {
    if (!userId) return null;
    try {
      const docRef = doc(db, 'staffUsers', userId);
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        const u = snap.data() as StaffUser;
        if (u && !isMockStaffUser(u)) {
          return {
            ...u,
            id: u.id || snap.id,
            active: u.active !== false,
            pin: '',
            password: undefined,
            credentialHash: u.credentialHash,
            credentialSalt: u.credentialSalt,
            credentialIterations: u.credentialIterations,
          };
        }
      }
    } catch (err: any) {
      console.warn('[FirestoreSync] getFreshStaffUser notice:', err?.message || err);
    }
    return null;
  }

  public async purgeMockStaffUsersFromFirestore(): Promise<void> {
    try {
      const mockIds = ['staff-1', 'staff-2', 'staff-3', 'staff-4'];
      for (const id of mockIds) {
        const docRef = doc(db, 'staffUsers', id);
        await deleteDoc(docRef).catch(() => {});
      }
    } catch (err: any) {
      console.warn('[FirestoreSync] Error purging mock staff from Firestore:', err?.message || err);
    }
  }

  private hasPurgedRemoteMockData = false;

  public async purgeAllRemoteMockData(): Promise<void> {
    if (!FirebaseAuthService.hasFirebaseSession() || this.hasPurgedRemoteMockData) return;
    const currentRole = StorageService.getSettings()?.currentStaffRole || 'Owner';
    if (currentRole !== 'Owner' && currentRole !== 'Manager') return;
    this.hasPurgedRemoteMockData = true;

    try {
      if (currentRole === 'Owner') {
        await this.purgeMockStaffUsersFromFirestore();
      }

      // 1. Purge purchases
      const pSnap = await getDocs(collection(db, 'purchases'));
      for (const d of pSnap.docs) {
        if (isMockPurchase({ id: d.id, ...d.data() })) {
          await deleteDoc(d.ref).catch(() => {});
        }
      }

      // 2. Purge expenses
      const eSnap = await getDocs(collection(db, 'expenses'));
      for (const d of eSnap.docs) {
        if (isMockExpense({ id: d.id, ...d.data() })) {
          await deleteDoc(d.ref).catch(() => {});
        }
      }

      // 3. Purge announcements
      const aSnap = await getDocs(collection(db, 'announcements'));
      for (const d of aSnap.docs) {
        if (isMockAnnouncement({ id: d.id, ...d.data() })) {
          await deleteDoc(d.ref).catch(() => {});
        }
      }

      // 4. Purge stock transfers
      const tSnap = await getDocs(collection(db, 'stock_transfers'));
      for (const d of tSnap.docs) {
        if (isMockStockTransfer({ id: d.id, ...d.data() })) {
          await deleteDoc(d.ref).catch(() => {});
        }
      }

      // 5. Purge mock customers & suppliers (Note: sales, auditLogs, and activityLogs are immutable/append-only per R4 and are filtered in-memory)
      const cSnap = await getDocs(collection(db, 'customers'));
      for (const d of cSnap.docs) {
        if (isMockCustomer({ id: d.id, ...d.data() })) {
          await deleteDoc(d.ref).catch(() => {});
        }
      }
      const supSnap = await getDocs(collection(db, 'suppliers'));
      for (const d of supSnap.docs) {
        if (isMockSupplier({ id: d.id, ...d.data() })) {
          await deleteDoc(d.ref).catch(() => {});
        }
      }

      // 6. Cash Drawer
      const drawerSnap = await getDoc(doc(db, 'cashDrawer', 'current'));
      if (drawerSnap.exists() && isMockCashDrawer(drawerSnap.data() as CashDrawerRecord)) {
        await setDoc(doc(db, 'cashDrawer', 'current'), StorageService.getCashDrawer()).catch(() => {});
      }
    } catch (err: any) {
      console.warn('[FirestoreSync] purgeAllRemoteMockData error:', err?.message || err);
    }
  }

  public async syncStaffUser(staff: StaffUser): Promise<void> {
    try {
      const docRef = doc(db, 'staffUsers', staff.id);
      let credentialHash = staff.credentialHash;
      let credentialSalt = staff.credentialSalt;
      let credentialIterations = staff.credentialIterations;
      const rawCred = (staff.password || staff.pin || '').trim();
      if (rawCred && (!credentialHash || !credentialHash.startsWith('pbkdf2_') || !credentialSalt)) {
        const pbkdf2 = await FirebaseAuthService.derivePbkdf2Hash(rawCred, credentialSalt, credentialIterations);
        credentialHash = pbkdf2.credentialHash;
        credentialSalt = pbkdf2.credentialSalt;
        credentialIterations = pbkdf2.credentialIterations;
      }
      const sanitized: Record<string, any> = {
        ...staff,
        ...(credentialHash ? { credentialHash } : {}),
        ...(credentialSalt ? { credentialSalt } : {}),
        ...(credentialIterations ? { credentialIterations } : {}),
        updatedAt: new Date().toISOString(),
      };
      delete sanitized.pin;
      delete sanitized.password;

      await setDoc(docRef, sanitizeForFirestore(sanitized), { merge: true });
      // Explicitly remove any legacy plaintext pin/password stored in Firestore (R3)
      await updateDoc(docRef, {
        pin: deleteField(),
        password: deleteField(),
      }).catch(() => {});

      if (staff.firebaseUid) {
        await setDoc(doc(db, 'staffAccess', staff.firebaseUid), {
          uid: staff.firebaseUid,
          staffId: staff.id,
          username: staff.username,
          name: staff.name,
          role: staff.role,
          email: staff.email || FirebaseAuthService.getAuthEmail(staff),
          active: staff.active !== false,
          updatedAt: new Date().toISOString(),
        }, { merge: true }).catch(() => {});
      }

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing staff user:', err?.message || err);
    }
  }

  public async deleteStaffUser(id: string): Promise<void> {
    try {
      const docRef = doc(db, 'staffUsers', id);
      await deleteDoc(docRef);
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error deleting staff user:', err?.message || err);
    }
  }

  public async syncRolePermissions(permissions: Record<any, any>): Promise<void> {
    try {
      const docRef = doc(db, 'rolePermissions', 'global');
      await setDoc(docRef, sanitizeForFirestore({
        permissions,
        lastSyncedAt: new Date().toISOString(),
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing role permissions:', err?.message || err);
    }
  }

  /**
   * R9: Atomically records an individual cash drawer entry without overwriting the shared cashDrawer/current document.
   * 1. Writes an idempotent document at cashDrawerShifts/{shiftId}/entries/{entry.id} with cashierId and terminalId.
   * 2. Applies delta increments (increment() + arrayUnion()) to cashDrawer/current so concurrent terminals never overwrite each other.
   */
  public async syncCashDrawerEntry(params: {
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
  }): Promise<void> {
    if (!params?.entry?.id) return;
    try {
      const nowIso = new Date().toISOString();
      const { shiftId, entry, isSaleCash } = params;
      const roundedAmt = Math.round(Number(entry.amount) || 0);
      if (roundedAmt <= 0) return;

      const activeShiftId = shiftId || `shift-${nowIso.slice(0, 10)}`;
      const entryRef = doc(db, 'cashDrawerShifts', activeShiftId, 'entries', entry.id);
      const drawerRef = doc(db, 'cashDrawer', 'current');

      await runTransaction(db, async (tx) => {
        const existingEntrySnap = await tx.get(entryRef);
        const drawerSnap = await tx.get(drawerRef);

        // Idempotency guard: if this exact entry ID already exists in Firestore, do not double-increment
        if (existingEntrySnap.exists()) {
          return;
        }

        tx.set(entryRef, sanitizeForFirestore({
          ...entry,
          amount: roundedAmt,
          shiftId: activeShiftId,
          updatedAt: nowIso,
        }));

        const isIn = entry.type === 'in';
        const signedDelta = isIn ? roundedAmt : -roundedAmt;
        const manualItem = {
          reason: entry.description,
          amount: roundedAmt,
          time: entry.timestamp || nowIso,
          entryType: entry.entryType,
          cashierId: entry.cashierId,
          terminalId: entry.terminalId,
        };

        if (drawerSnap.exists()) {
          const updateFields: Record<string, any> = {
            expectedInDrawer: increment(signedDelta),
            transactions: arrayUnion(sanitizeForFirestore(entry)),
            lastSyncedAt: nowIso,
          };
          if (isIn) {
            updateFields.totalCashIn = increment(roundedAmt);
            if (isSaleCash) {
              updateFields.cashSales = increment(roundedAmt);
            } else {
              updateFields.cashInManual = arrayUnion(sanitizeForFirestore(manualItem));
            }
          } else {
            updateFields.totalCashOut = increment(roundedAmt);
            updateFields.cashOutManual = arrayUnion(sanitizeForFirestore(manualItem));
          }
          tx.update(drawerRef, updateFields);
        } else {
          const localDrawer = StorageService.getCashDrawer();
          const openingFloat = Math.round(Number(localDrawer.openingFloat || localDrawer.openingBalance || 0));
          tx.set(drawerRef, sanitizeForFirestore({
            id: activeShiftId,
            date: localDrawer.date || nowIso.slice(0, 10),
            openedAt: localDrawer.openedAt || nowIso,
            openedBy: localDrawer.openedBy || entry.cashierId || 'Staff',
            status: 'open',
            openingFloat,
            cashSales: isIn && isSaleCash ? roundedAmt : 0,
            cashInManual: isIn && !isSaleCash ? [manualItem] : [],
            cashOutManual: !isIn ? [manualItem] : [],
            totalCashIn: isIn ? roundedAmt : 0,
            totalCashOut: !isIn ? roundedAmt : 0,
            expectedInDrawer: openingFloat + signedDelta,
            transactions: [entry],
            lastSyncedAt: nowIso,
          }), { merge: true });
        }
      });

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing cash drawer entry delta:', err?.message || err);
    }
  }

  public async syncCashDrawer(drawer: CashDrawerRecord): Promise<void> {
    try {
      const docRef = doc(db, 'cashDrawer', 'current');
      await setDoc(docRef, sanitizeForFirestore({
        ...drawer,
        lastSyncedAt: new Date().toISOString(),
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing cash drawer:', err?.message || err);
    }
  }

  public async syncClosedCashDrawerShift(shift: CashDrawerRecord): Promise<void> {
    try {
      const nowIso = new Date().toISOString();
      const shiftId = shift.id || `shift-${shift.date || nowIso.slice(0, 10)}-${Date.now()}`;
      const drawerRef = doc(db, 'cashDrawer', 'current');
      const shiftDocRef = doc(db, 'cashDrawerShifts', shiftId);
      const roundedCounted = Math.round(Number(shift.actualCounted) || 0);

      // R9: Close shift inside a transaction reading the authoritative cloud expectedInDrawer so variance is never computed from a stale local drawer
      await runTransaction(db, async (tx) => {
        const drawerSnap = await tx.get(drawerRef);
        const liveDrawer = drawerSnap.exists() ? (drawerSnap.data() as CashDrawerRecord) : shift;
        const authoritativeExpected = Math.round(Number(liveDrawer.expectedInDrawer ?? shift.expectedInDrawer ?? 0));
        const authoritativeVariance = Math.round(roundedCounted - authoritativeExpected);

        const closedPayload = sanitizeForFirestore({
          ...liveDrawer,
          id: shiftId,
          status: 'closed',
          closedAt: shift.closedAt || nowIso,
          closedBy: shift.closedBy || liveDrawer.closedBy || 'Manager',
          actualCounted: roundedCounted,
          expectedInDrawer: authoritativeExpected,
          variance: authoritativeVariance,
          closingNotes: shift.closingNotes || '',
          archivedAt: nowIso,
          lastSyncedAt: nowIso,
        });

        tx.set(drawerRef, closedPayload, { merge: true });
        tx.set(shiftDocRef, closedPayload, { merge: true });
      });

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error archiving closed cash drawer shift:', err?.message || err);
    }
  }

  public async syncOpenedCashDrawerShift(shift: CashDrawerRecord): Promise<void> {
    if (!shift?.id) return;
    try {
      const nowIso = new Date().toISOString();
      const drawerRef = doc(db, 'cashDrawer', 'current');
      const shiftDocRef = doc(db, 'cashDrawerShifts', shift.id);
      const payload = sanitizeForFirestore({
        ...shift,
        status: 'open',
        syncedAt: nowIso,
        lastSyncedAt: nowIso,
      });

      await runTransaction(db, async (tx) => {
        const currentSnap = await tx.get(drawerRef);
        if (currentSnap.exists()) {
          const liveCurrent = currentSnap.data() as CashDrawerRecord;
          // If an unarchived previous open shift existed in cloud, preserve & close it inside cashDrawerShifts
          if (liveCurrent.id && liveCurrent.id !== shift.id && liveCurrent.status !== 'closed') {
            tx.set(doc(db, 'cashDrawerShifts', liveCurrent.id), sanitizeForFirestore({
              ...liveCurrent,
              status: 'closed',
              closedAt: liveCurrent.closedAt || nowIso,
              lastSyncedAt: nowIso,
            }), { merge: true });
          }
        }
        tx.set(drawerRef, payload);
        tx.set(shiftDocRef, payload, { merge: true });
      });

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing newly opened cash drawer shift:', err?.message || err);
    }
  }

  /**
   * Atomically records a Credit Sale debt repayment across creditSales, customers, cashDrawer/cashDrawerShifts, and auditLogs.
   */
  public async syncCreditRepayment(params: {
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
  }): Promise<{ success: boolean; error?: string }> {
    const { repayment, creditSale, cashDrawerShiftId, cashTxEntry } = params;
    if (!repayment?.id || !repayment?.creditSaleId) {
      return { success: false, error: 'Missing repayment identifier.' };
    }
    try {
      const nowIso = new Date().toISOString();
      let committedCredit: CreditSaleRecord | null = null;
      let committedCustomer: Customer | null = null;

      await runTransaction(db, async (tx) => {
        // Phase 1: Reads
        const creditRef = doc(db, 'creditSales', repayment.creditSaleId);
        const creditSnap = await tx.get(creditRef);

        const custId = creditSale.customerId || repayment.customerId;
        const custRef = custId ? doc(db, 'customers', custId) : null;
        const custSnap = custRef ? await tx.get(custRef) : null;

        const isCash = repayment.paymentMethod === 'cash' && cashTxEntry && cashTxEntry.amount > 0;
        const drawerRef = isCash ? doc(db, 'cashDrawer', 'current') : null;
        const drawerSnap = drawerRef ? await tx.get(drawerRef) : null;
        const liveDrawer = drawerSnap && drawerSnap.exists() ? (drawerSnap.data() as CashDrawerRecord) : undefined;
        const activeShiftId = liveDrawer?.id || cashDrawerShiftId || `shift-${nowIso.slice(0, 10)}`;
        const shiftEntryRef = isCash && cashTxEntry
          ? doc(db, 'cashDrawerShifts', activeShiftId, 'entries', cashTxEntry.id)
          : null;
        const shiftEntrySnap = shiftEntryRef ? await tx.get(shiftEntryRef) : null;

        // Phase 2: Validate against authoritative cloud credit record
        const baseCredit: CreditSaleRecord = creditSnap.exists()
          ? (creditSnap.data() as CreditSaleRecord)
          : { ...creditSale, repayments: [], remainingBalance: creditSale.remainingBalance + repayment.amount, totalPaid: Math.max(0, (creditSale.totalPaid || 0) - repayment.amount) };

        const existingRepayments = Array.isArray(baseCredit.repayments) ? baseCredit.repayments : [];
        if (
          existingRepayments.some(
            r => r.id === repayment.id || (repayment.receiptVoucherNumber && r.receiptVoucherNumber === repayment.receiptVoucherNumber)
          )
        ) {
          committedCredit = baseCredit;
          return; // Idempotent exit
        }

        if (baseCredit.status === 'cancelled' || baseCredit.status === 'bad_debt') {
          throw new Error(`Contract #${baseCredit.creditNumber} is ${baseCredit.status.replace(/_/g, ' ')}.`);
        }

        const livePrevBalance = Math.round(Number(baseCredit.remainingBalance) || 0);
        if (livePrevBalance <= 0 || baseCredit.status === 'paid') {
          throw new Error(`Contract #${baseCredit.creditNumber} is already settled.`);
        }

        const repayAmt = Math.min(Math.round(Number(repayment.amount) || 0), livePrevBalance);
        if (repayAmt <= 0) {
          throw new Error('Repayment amount must be greater than 0.');
        }

        const newRemaining = livePrevBalance - repayAmt;
        const newTotalPaid = Math.round((baseCredit.totalPaid || 0) + repayAmt);
        const updatedRepayment: CreditRepaymentRecord = {
          ...repayment,
          amount: repayAmt,
          previousBalance: livePrevBalance,
          newBalance: newRemaining,
          recordedInCashDrawer: repayment.paymentMethod === 'cash',
        };

        let updatedInstallments = baseCredit.installments;
        if (Array.isArray(baseCredit.installments) && baseCredit.installments.length > 0) {
          let remainingToAllocate = repayAmt;
          updatedInstallments = baseCredit.installments.map(inst => {
            if (remainingToAllocate <= 0) return inst;
            const unpaidOnInst = Math.max(0, inst.amountDue - (inst.amountPaid || 0));
            if (unpaidOnInst <= 0) return inst;
            const payForThis = Math.min(unpaidOnInst, remainingToAllocate);
            remainingToAllocate -= payForThis;
            const updatedPaid = (inst.amountPaid || 0) + payForThis;
            const isSettled = updatedPaid >= inst.amountDue;
            return {
              ...inst,
              amountPaid: updatedPaid,
              status: isSettled ? 'paid' : (inst.status === 'overdue' ? 'overdue' : 'partially_paid'),
              paidDate: isSettled ? nowIso : inst.paidDate,
              paidAmount: updatedPaid,
            };
          });
        }

        const nextStatus: CreditSaleRecord['status'] = newRemaining <= 0 ? 'paid' : 'partially_paid';
        committedCredit = {
          ...baseCredit,
          repayments: [updatedRepayment, ...existingRepayments],
          remainingBalance: newRemaining,
          totalPaid: newTotalPaid,
          installments: updatedInstallments || [],
          status: nextStatus,
          ...(newRemaining <= 0 ? { settledAt: nowIso } : {}),
        };

        // Phase 3: Atomic writes
        tx.set(creditRef, sanitizeForFirestore({
          ...committedCredit,
          syncedAt: nowIso,
        }), { merge: true });

        if (custRef && custSnap && custSnap.exists()) {
          const liveCust = custSnap.data() as Customer;
          const nextBal = Math.max(0, Math.round(Number(liveCust.outstandingCreditBalance || 0) - repayAmt));
          let nextCreditStatus = liveCust.creditStatus;
          if (nextCreditStatus !== 'blocked') {
            if (liveCust.creditLimit && nextBal >= liveCust.creditLimit) {
              nextCreditStatus = 'warning';
            } else if (nextBal === 0) {
              nextCreditStatus = 'allowed';
            }
          }
          tx.update(custRef, sanitizeForFirestore({
            outstandingCreditBalance: nextBal,
            ...(nextCreditStatus ? { creditStatus: nextCreditStatus } : {}),
            updatedAt: nowIso,
          }));
          committedCustomer = {
            ...liveCust,
            outstandingCreditBalance: nextBal,
            ...(nextCreditStatus ? { creditStatus: nextCreditStatus } : {}),
          };
        }

        if (isCash && drawerRef && shiftEntryRef && cashTxEntry && !shiftEntrySnap?.exists()) {
          const activeLocId = StorageService.getActiveLocationId();
          const manualItem = {
            reason: cashTxEntry.description,
            amount: repayAmt,
            time: cashTxEntry.timestamp || nowIso,
            entryType: 'credit_repayment' as const,
            cashierId: cashTxEntry.cashierId,
            terminalId: cashTxEntry.terminalId,
          };
          tx.set(shiftEntryRef, sanitizeForFirestore({
            ...cashTxEntry,
            amount: repayAmt,
            shiftId: activeShiftId,
            locationId: activeLocId,
            updatedAt: nowIso,
          }));
          if (liveDrawer) {
            tx.update(drawerRef, {
              expectedInDrawer: increment(repayAmt),
              totalCashIn: increment(repayAmt),
              cashInManual: arrayUnion(sanitizeForFirestore(manualItem)),
              transactions: arrayUnion(sanitizeForFirestore({ ...cashTxEntry, amount: repayAmt })),
              lastSyncedAt: nowIso,
            });
          } else {
            const localDrawer = StorageService.getCashDrawer();
            const openingFloat = Math.round(Number(localDrawer.openingFloat || localDrawer.openingBalance || 0));
            tx.set(drawerRef, sanitizeForFirestore({
              id: activeShiftId,
              date: localDrawer.date || nowIso.slice(0, 10),
              openedAt: localDrawer.openedAt || nowIso,
              openedBy: localDrawer.openedBy || cashTxEntry.cashierId || 'Staff',
              status: 'open',
              openingFloat,
              cashSales: 0,
              cashInManual: [manualItem],
              cashOutManual: [],
              totalCashIn: repayAmt,
              totalCashOut: 0,
              expectedInDrawer: openingFloat + repayAmt,
              transactions: [{ ...cashTxEntry, amount: repayAmt }],
              lastSyncedAt: nowIso,
            }), { merge: true });
          }
        }

        const auditId = `audit-cr-${repayment.id}`;
        tx.set(doc(db, 'auditLogs', auditId), sanitizeAuditLogForFirestore({
          id: auditId,
          timestamp: nowIso,
          staffId: repayment.collectedById || repayment.collectedBy || 'cashier',
          staffName: repayment.collectedBy || 'Cashier',
          staffRole: 'Cashier',
          actionType: 'CREDIT_REPAYMENT_COLLECTED',
          category: 'sales',
          severity: 'success',
          summary: `Collected credit repayment #${repayment.receiptVoucherNumber}: ${repayAmt.toLocaleString()} Ks from ${repayment.customerName}`,
          details: {
            targetId: repayment.creditSaleId,
            invoiceNumber: repayment.invoiceNumber,
            amount: repayAmt,
            paymentMethod: repayment.paymentMethod,
          },
        }));
      });

      if (committedCredit) {
        StorageService.saveCreditSale(committedCredit, false);
      }
      if (committedCustomer) {
        StorageService.saveCustomer(committedCustomer, false);
      }
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
      return { success: true };
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing credit repayment:', err?.message || err);
      return { success: false, error: err?.message || 'Failed to sync repayment.' };
    }
  }

  public async syncCreditSaleStatus(params: {
    creditSale: CreditSaleRecord;
    customer?: Customer;
  }): Promise<void> {
    const { creditSale, customer } = params;
    if (!creditSale?.id) return;
    try {
      const nowIso = new Date().toISOString();
      await runTransaction(db, async (tx) => {
        const creditRef = doc(db, 'creditSales', creditSale.id);
        tx.set(creditRef, sanitizeForFirestore({
          ...creditSale,
          syncedAt: nowIso,
        }), { merge: true });

        if (customer?.id) {
          const custRef = doc(db, 'customers', customer.id);
          tx.set(custRef, sanitizeForFirestore({
            outstandingCreditBalance: customer.outstandingCreditBalance ?? 0,
            creditStatus: customer.creditStatus || 'allowed',
            updatedAt: nowIso,
          }), { merge: true });
        }
      });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing credit status:', err?.message || err);
    }
  }

  public async syncSocialMarketingState(state: any): Promise<void> {
    if (!state) return;
    try {
      const docRef = doc(db, 'socialMarketing', 'state');
      await setDoc(docRef, sanitizeForFirestore({
        ...state,
        syncedAt: new Date().toISOString(),
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing social marketing state:', err?.message || err);
    }
  }

  public async syncPreOrders(preOrders: PreOrder[]): Promise<void> {
    await this.batchWriteCollection('preOrders', preOrders, po => po.id);
  }

  public async syncStockAdjustment(adj: StockAdjustment): Promise<void> {
    try {
      const nowIso = new Date().toISOString();
      const effectiveLocId = adj.locationId || StorageService.getActiveLocationId();
      const effectiveLocName = adj.locationName || StorageService.getLocations().find(l => l.id === effectiveLocId)?.name || 'Main Store';
      const cleanedImeis = Array.from(new Set((adj.imeiList || []).map(im => String(im || '').trim()).filter(Boolean)));
      const delta = Number(adj.quantityChange || 0);
      const isReduction =
        delta < 0 ||
        adj.type === 'reduce' ||
        adj.reason === 'damaged' ||
        adj.reason === 'return_supplier' ||
        adj.reason === 'sample';

      // R5: Always apply stock adjustments via an atomic Firestore transaction (products + branch_inventory + device_units + stockAdjustments)
      await runTransaction(db, async (tx) => {
        const prodRef = doc(db, 'products', adj.productId);
        const branchDocId = `${adj.productId}_${effectiveLocId}`;
        const branchRef = doc(db, 'branch_inventory', branchDocId);
        const adjRef = doc(db, 'stockAdjustments', adj.id);

        // Firestore transaction rule: perform ALL reads before ANY writes
        const [prodSnap, branchSnap, existingAdjSnap] = await Promise.all([
          tx.get(prodRef),
          tx.get(branchRef),
          tx.get(adjRef),
        ]);

        // Only apply the stock delta if this adjustment hasn't already been committed
        if (!existingAdjSnap.exists() && prodSnap.exists()) {
          const liveProd = prodSnap.data() as Product;
          const curStock = Number(liveProd.stock ?? 0);
          if (curStock + delta < 0) {
            throw new Error(`INSUFFICIENT_STOCK: Cannot reduce stock of "${liveProd.name}" by ${Math.abs(delta)} (current cloud stock: ${curStock}).`);
          }

          const liveBranch = branchSnap.exists() ? (branchSnap.data() as BranchInventory) : undefined;
          const curBranchOnHand = Number(liveBranch?.onHandStock ?? curStock);
          const curBranchReserved = Number(liveBranch?.reservedStock ?? 0);
          const nextBranchOnHand = Math.max(curBranchReserved, curBranchOnHand + delta);

          const prodUpdate: Record<string, any> = {
            stock: increment(delta),
            updatedAt: nowIso,
            lastModifiedAt: nowIso,
          };

          if (cleanedImeis.length > 0) {
            if (isReduction) {
              const removedSet = new Set(cleanedImeis);
              if (liveProd.imeiList) {
                prodUpdate.imeiList = liveProd.imeiList.filter(im => !removedSet.has(String(im).trim()));
              }
              if (liveProd.imeiPairs) {
                const filteredPairs = liveProd.imeiPairs.filter(
                  pair => !removedSet.has(String(pair.imei1).trim()) && (!pair.imei2 || !removedSet.has(String(pair.imei2).trim()))
                );
                prodUpdate.imeiPairs = filteredPairs;
                const latestRemainingPair = [...filteredPairs]
                  .reverse()
                  .find(p => p.costPrice !== undefined && Number(p.costPrice) >= 0);
                if (latestRemainingPair && latestRemainingPair.costPrice !== undefined) {
                  prodUpdate.costPrice = Math.round(Number(latestRemainingPair.costPrice));
                }
              }
            } else if (delta > 0 || adj.type === 'add' || adj.reason === 'restock') {
              const mergedList = Array.from(new Set([...(liveProd.imeiList || []).map(im => String(im).trim()), ...cleanedImeis]));
              prodUpdate.imeiList = mergedList;

              const existingPairs = Array.isArray(liveProd.imeiPairs) ? [...liveProd.imeiPairs] : [];
              const existingPairKeys = new Set<string>();
              existingPairs.forEach(p => {
                if (p.imei1) existingPairKeys.add(String(p.imei1).trim());
                if (p.imei2) existingPairKeys.add(String(p.imei2).trim());
              });
              cleanedImeis.forEach(im => {
                if (!existingPairKeys.has(im)) {
                  existingPairs.push({
                    imei1: im,
                    status: 'In Stock',
                    costPrice: liveProd.costPrice,
                    sellingPrice: liveProd.sellingPrice,
                    receivedDate: nowIso,
                    locationId: effectiveLocId,
                    locationName: effectiveLocName,
                  });
                  existingPairKeys.add(im);
                }
              });
              prodUpdate.imeiPairs = existingPairs;
            }
          }

          tx.update(prodRef, sanitizeForFirestore(prodUpdate));
          tx.set(
            branchRef,
            sanitizeForFirestore({
              id: branchDocId,
              productId: adj.productId,
              locationId: effectiveLocId,
              onHandStock: nextBranchOnHand,
              reservedStock: curBranchReserved,
              availableStock: Math.max(0, nextBranchOnHand - curBranchReserved),
              minThreshold: liveBranch?.minThreshold ?? liveProd.minStockAlert ?? 2,
              localSellingPrice: liveBranch?.localSellingPrice ?? liveProd.sellingPrice,
              updatedAt: nowIso,
            }),
            { merge: true }
          );

          for (const im of cleanedImeis.slice(0, 100)) {
            tx.set(
              doc(db, 'device_units', im),
              sanitizeForFirestore({
                id: im,
                imei: im,
                imei1: im,
                productId: adj.productId,
                productName: liveProd.name || adj.productName,
                locationId: effectiveLocId,
                locationName: effectiveLocName,
                currentLocationId: effectiveLocId,
                status: isReduction ? 'written_off' : 'in_stock',
                lastAdjustmentId: adj.id,
                updatedAt: nowIso,
              }),
              { merge: true }
            );
          }
        }

        tx.set(adjRef, sanitizeForFirestore({
          ...adj,
          locationId: effectiveLocId,
          locationName: effectiveLocName,
          updatedAt: nowIso,
        }), { merge: true });
      });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing stock adjustment:', err?.message || err);
    }
  }

  public async syncStockAdjustments(adjs: StockAdjustment[]): Promise<void> {
    await this.batchWriteCollection('stockAdjustments', adjs, a => a.id);
  }

  public async syncPriceChanges(pcs: PriceChangeRecord[]): Promise<void> {
    await this.batchWriteCollection('priceChanges', pcs, p => p.id);
  }

  public async syncStockAudit(audit: StockAuditSession): Promise<void> {
    if (!audit?.id) return;
    try {
      await setDoc(
        doc(db, 'stockAudits', audit.id),
        sanitizeForFirestore({
          ...audit,
          syncedAt: new Date().toISOString(),
        }),
        { merge: true }
      );
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing stock audit:', err?.message || err);
    }
  }

  public async deleteStockAudit(id: string): Promise<void> {
    if (!id) return;
    try {
      const ref = doc(db, 'stockAudits', id);
      const snap = await getDoc(ref);
      if (snap.exists()) {
        const data = snap.data() as StockAuditSession;
        if (data?.reconciled || data?.status === 'completed') {
          console.warn('[FirestoreSync] Blocked deleting reconciled stock audit in Firestore:', id);
          return;
        }
      }
      await deleteDoc(ref);
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error deleting stock audit:', err?.message || err);
    }
  }

  public async syncReconcileStockAudit(params: {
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
  }): Promise<void> {
    const { audit, adjustments, productUpdates } = params;
    if (!audit?.id) return;

    try {
      const nowIso = new Date().toISOString();
      const deviceUnitOps: Array<{
        imei: string;
        productId: string;
        productName: string;
        branchId: string;
        branchName: string;
        status: 'in_stock' | 'written_off';
      }> = [];

      productUpdates.forEach(pu => {
        pu.addedImeis.forEach(im => {
          const clean = String(im || '').trim();
          if (clean) {
            deviceUnitOps.push({
              imei: clean,
              productId: pu.product.id,
              productName: pu.product.name,
              branchId: pu.branchId,
              branchName: audit.locationName || 'Main Store',
              status: 'in_stock',
            });
          }
        });
        pu.removedImeis.forEach(im => {
          const clean = String(im || '').trim();
          if (clean) {
            deviceUnitOps.push({
              imei: clean,
              productId: pu.product.id,
              productName: pu.product.name,
              branchId: pu.branchId,
              branchName: audit.locationName || 'Main Store',
              status: 'written_off',
            });
          }
        });
      });

      const txWriteCount = 1 + adjustments.length + productUpdates.length * 2;
      const inlineDeviceOps = txWriteCount + deviceUnitOps.length <= 450 ? deviceUnitOps : [];
      const overflowDeviceOps = inlineDeviceOps.length === 0 ? deviceUnitOps : [];

      let committed = false;
      await runTransaction(db, async (tx) => {
        const auditRef = doc(db, 'stockAudits', audit.id);
        const auditSnap = await tx.get(auditRef);
        if (auditSnap.exists()) {
          const cloudAudit = auditSnap.data() as StockAuditSession;
          if (cloudAudit?.reconciled || cloudAudit?.status === 'completed') {
            return; // Idempotent skip if already reconciled in cloud
          }
        }

        // Read all affected products & branch_inventory docs before any writes
        const readEntries = await Promise.all(
          productUpdates.map(async (pu) => {
            const prodRef = doc(db, 'products', pu.product.id);
            const branchKey = `${pu.product.id}_${pu.branchId}`;
            const branchRef = doc(db, 'branch_inventory', branchKey);
            const [prodSnap, branchSnap] = await Promise.all([tx.get(prodRef), tx.get(branchRef)]);
            return { pu, prodRef, branchRef, branchKey, prodSnap, branchSnap };
          })
        );

        // 1. Update products & branch_inventory atomically
        for (const entry of readEntries) {
          const { pu, prodRef, branchRef, branchKey, prodSnap, branchSnap } = entry;
          const liveProd = prodSnap.exists() ? (prodSnap.data() as Product) : undefined;
          const liveStock = Number(liveProd?.stock ?? pu.product.stock ?? 0);
          const nextGlobalStock = Math.max(0, liveStock + pu.deltaStock);

          if (prodSnap.exists()) {
            tx.update(
              prodRef,
              sanitizeForFirestore({
                stock: pu.deltaStock !== 0 ? increment(pu.deltaStock) : nextGlobalStock,
                imeiList: Array.isArray(pu.product.imeiList) ? pu.product.imeiList : [],
                imeiPairs: Array.isArray(pu.product.imeiPairs) ? pu.product.imeiPairs : [],
                updatedAt: nowIso,
                lastModifiedAt: nowIso,
                syncedAt: nowIso,
              })
            );
          }

          const liveBranch = branchSnap.exists() ? (branchSnap.data() as BranchInventory) : undefined;
          const curReserved = Number(liveBranch?.reservedStock ?? pu.branchReserved ?? 0);
          const curOnHand = Number(liveBranch?.onHandStock ?? Math.max(0, pu.branchOnHand - pu.deltaStock));
          const nextOnHand = liveBranch
            ? Math.max(curReserved, curOnHand + pu.deltaStock)
            : pu.branchOnHand;

          tx.set(
            branchRef,
            sanitizeForFirestore({
              id: branchKey,
              productId: pu.product.id,
              locationId: pu.branchId,
              onHandStock: nextOnHand,
              reservedStock: curReserved,
              availableStock: Math.max(0, nextOnHand - curReserved),
              minThreshold: liveBranch?.minThreshold ?? pu.product.minStockAlert ?? 2,
              localSellingPrice: liveBranch?.localSellingPrice ?? pu.product.sellingPrice,
              updatedAt: nowIso,
            }),
            { merge: true }
          );
        }

        // 2. Write StockAdjustment records
        for (const adj of adjustments) {
          tx.set(
            doc(db, 'stockAdjustments', adj.id),
            sanitizeForFirestore({
              ...adj,
              syncedAt: nowIso,
            }),
            { merge: true }
          );
        }

        // 3. Write inline device_units updates when within transaction budget
        for (const du of inlineDeviceOps) {
          tx.set(
            doc(db, 'device_units', du.imei),
            sanitizeForFirestore({
              id: du.imei,
              imei: du.imei,
              imei1: du.imei,
              productId: du.productId,
              productName: du.productName,
              locationId: du.branchId,
              locationName: du.branchName,
              currentLocationId: du.branchId,
              status: du.status,
              auditMissing: du.status === 'written_off' ? true : false,
              lastAuditId: audit.id,
              lastAuditNumber: audit.auditNumber,
              updatedAt: nowIso,
            }),
            { merge: true }
          );
        }

        // 4. Mark audit session reconciled in Firestore
        tx.set(
          auditRef,
          sanitizeForFirestore({
            ...audit,
            reconciled: true,
            status: 'completed',
            syncedAt: nowIso,
          }),
          { merge: true }
        );

        committed = true;
      });

      // If catalog had many IMEIs (>450 tx ops), batch commit device_units cleanly
      if (committed && overflowDeviceOps.length > 0) {
        const CHUNK = 400;
        for (let i = 0; i < overflowDeviceOps.length; i += CHUNK) {
          const batch = writeBatch(db);
          overflowDeviceOps.slice(i, i + CHUNK).forEach(du => {
            batch.set(
              doc(db, 'device_units', du.imei),
              sanitizeForFirestore({
                id: du.imei,
                imei: du.imei,
                imei1: du.imei,
                productId: du.productId,
                productName: du.productName,
                locationId: du.branchId,
                locationName: du.branchName,
                currentLocationId: du.branchId,
                status: du.status,
                auditMissing: du.status === 'written_off' ? true : false,
                lastAuditId: audit.id,
                lastAuditNumber: audit.auditNumber,
                updatedAt: nowIso,
              }),
              { merge: true }
            );
          });
          await batch.commit();
        }
      }

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing reconciled stock audit:', err?.message || err);
    }
  }

  public async syncStockAudits(audits: StockAuditSession[]): Promise<void> {
    await this.batchWriteCollection('stockAudits', audits, a => a.id);
  }

  public async syncDamageLogs(logs: DamageLog[]): Promise<void> {
    await this.batchWriteCollection('damageLogs', logs, d => d.id);
  }

  public async syncMonthlyCapitalSnapshot(snapshot: MonthlyCapitalSnapshot): Promise<void> {
    if (!snapshot?.monthYM) return;
    try {
      const docRef = doc(db, 'monthlyCapitalSnapshots', snapshot.monthYM);
      await setDoc(docRef, sanitizeForFirestore({
        ...snapshot,
        syncedAt: new Date().toISOString(),
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing monthly capital snapshot:', err?.message || err);
    }
  }

  public async syncCashTransfers(transfers: CapitalCashTransfer[]): Promise<void> {
    await this.batchWriteCollection('capitalCashTransfers', transfers, t => t.id);
  }

  public async syncFocDistribution(record: FocDistributionRecord): Promise<void> {
    if (!record?.id) return;
    try {
      const docRef = doc(db, 'focDistributions', record.id);
      await setDoc(docRef, sanitizeForFirestore({
        ...record,
        syncedAt: new Date().toISOString(),
      }), { merge: true });
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing FOC distribution:', err?.message || err);
    }
  }

  public async deleteFocDistribution(id: string): Promise<void> {
    if (!id) return;
    try {
      await deleteDoc(doc(db, 'focDistributions', id));
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Error deleting FOC distribution:', err?.message || err);
    }
  }

  public async syncStockTransferDeviceUnits(params: {
    transferId: string;
    transferNumber: string;
    action: 'dispatch' | 'receive';
    locationId: string;
    locationName: string;
    imeiList: string[];
    missingImeis?: string[];
  }): Promise<void> {
    try {
      const nowIso = new Date().toISOString();
      const unitUpdates: Array<{ imei: string; status: 'in_transit' | 'in_stock' | 'quarantined' }> = [];

      for (const imei of params.imeiList || []) {
        const clean = imei?.trim();
        if (clean) {
          unitUpdates.push({
            imei: clean,
            status: params.action === 'dispatch' ? 'in_transit' : 'in_stock',
          });
        }
      }

      for (const missingImei of params.missingImeis || []) {
        const clean = missingImei?.trim();
        if (clean) {
          unitUpdates.push({ imei: clean, status: 'quarantined' });
        }
      }

      if (unitUpdates.length > 0) {
        const CHUNK_SIZE = 450;
        for (let i = 0; i < unitUpdates.length; i += CHUNK_SIZE) {
          const batch = writeBatch(db);
          for (const unit of unitUpdates.slice(i, i + CHUNK_SIZE)) {
            batch.set(doc(db, 'device_units', unit.imei), sanitizeForFirestore({
              id: unit.imei,
              imei1: unit.imei,
              status: unit.status,
              locationId: params.locationId,
              locationName: params.locationName,
              lastTransferId: params.transferId,
              lastTransferNumber: params.transferNumber,
              updatedAt: nowIso,
              syncedAt: nowIso,
            }), { merge: true });
          }
          await batch.commit();
        }
        this.updateStatus({ lastSyncedAt: new Date(), error: null });
      }
    } catch (err: any) {
      console.warn('[FirestoreSync] Error syncing stock transfer device units:', err?.message || err);
    }
  }

  // ==========================================
  // OFFLINE AUDIT LOG QUEUE & RETRY ENGINE
  // ==========================================

  /**
   * Retrieves pending activity logs stored in the localStorage offline queue.
   */
  public getPendingAuditLogs(): AuditLogEntry[] {
    if (typeof window === 'undefined') return [];
    try {
      const raw = localStorage.getItem(PENDING_AUDIT_LOGS_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (e) {
      console.error('[FirestoreSync] Error reading pending_audit_logs from localStorage:', e);
      return [];
    }
  }

  /**
   * Persists pending activity logs into the localStorage offline queue.
   */
  public savePendingAuditLogs(logs: AuditLogEntry[]): void {
    if (typeof window === 'undefined') return;
    try {
      localStorage.setItem(PENDING_AUDIT_LOGS_KEY, JSON.stringify(logs));
      window.dispatchEvent(new CustomEvent('mobileshop_pending_audit_updated', { 
        detail: { count: logs.length, pendingLogs: logs } 
      }));
    } catch (e) {
      console.error('[FirestoreSync] Error saving pending_audit_logs to localStorage:', e);
    }
  }

  /**
   * Enqueues an activity log into the offline queue when disconnected or sync fails.
   */
  public queuePendingAuditLog(entry: AuditLogEntry): void {
    if (!entry?.id) return;
    const currentQueue = this.getPendingAuditLogs();
    if (!currentQueue.some(item => item.id === entry.id)) {
      currentQueue.push(entry);
      // Bound size to prevent memory exhaustion
      if (currentQueue.length > 500) {
        currentQueue.shift();
      }
      this.savePendingAuditLogs(currentQueue);
      console.log(`[FirestoreSync] Queued activity log ${entry.id} in pending_audit_logs (${currentQueue.length} pending).`);
      this.updateStatus({ pendingAuditLogsCount: currentQueue.length });
    }
  }

  /**
   * Prunes stale logs from the offline queue based on retention cutoff.
   */
  public prunePendingAuditLogs(cutoffTimestamp: number): void {
    const currentQueue = this.getPendingAuditLogs();
    const filtered = currentQueue.filter(item => new Date(item.timestamp).getTime() >= cutoffTimestamp);
    if (filtered.length !== currentQueue.length) {
      this.savePendingAuditLogs(filtered);
      this.updateStatus({ pendingAuditLogsCount: filtered.length });
    }
  }

  /**
   * Pushes a single activity log to Firestore.
   * If the device is offline or sync fails, stores in pending_audit_logs queue.
   */
  public async pushActivityLog(entry: AuditLogEntry): Promise<void> {
    if (!entry?.id) return;

    // Check if device is offline or not authenticated
    if ((typeof navigator !== 'undefined' && !navigator.onLine) || !FirebaseAuthService.isAuthenticated()) {
      this.queuePendingAuditLog(entry);
      return;
    }

    try {
      const sanitized = sanitizeAuditLogForFirestore({
        ...entry,
        syncedAt: new Date().toISOString()
      });

      // Target immutable collection activityLogs as well as auditLogs
      const activityDocRef = doc(db, 'activityLogs', entry.id);
      const auditDocRef = doc(db, 'auditLogs', entry.id);

      const results = await Promise.allSettled([
        setDoc(activityDocRef, sanitized),
        setDoc(auditDocRef, sanitized)
      ]);

      const anyFailed = results.some(r => r.status === 'rejected');
      if (anyFailed) {
        const firstErr = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')?.reason;
        console.warn('[FirestoreSync] Push activity log rejected by Firestore, queueing in pending_audit_logs:', firstErr?.message || firstErr);
        this.queuePendingAuditLog(entry);
        return;
      }

      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] Failed to push activity log directly, queueing in pending_audit_logs:', err?.message || err);
      this.queuePendingAuditLog(entry);
    }
  }

  /**
   * Automatically pushes all queued pending_audit_logs to Firestore once network connection is restored.
   */
  public async flushPendingAuditLogs(): Promise<{ flushed: number; remaining: number }> {
    if (this.isFlushingLogs) {
      return { flushed: 0, remaining: this.getPendingAuditLogs().length };
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return { flushed: 0, remaining: this.getPendingAuditLogs().length };
    }

    if (!FirebaseAuthService.isAuthenticated()) {
      return { flushed: 0, remaining: this.getPendingAuditLogs().length };
    }

    const pending = this.getPendingAuditLogs();
    if (pending.length === 0) {
      this.updateStatus({ pendingAuditLogsCount: 0 });
      return { flushed: 0, remaining: 0 };
    }

    this.isFlushingLogs = true;
    console.log(`[FirestoreSync] Flushing ${pending.length} queued activity logs to Firestore...`);
    let flushedCount = 0;
    const remaining: AuditLogEntry[] = [];

    try {
      // Chunk into batches of 40 (each log writes to activityLogs + auditLogs, so 80 operations per batch)
      const BATCH_CHUNK_SIZE = 40;
      for (let i = 0; i < pending.length; i += BATCH_CHUNK_SIZE) {
        const chunk = pending.slice(i, i + BATCH_CHUNK_SIZE);
        const batch = writeBatch(db);

        for (const log of chunk) {
          if (!log?.id) continue;
          const sanitized = sanitizeAuditLogForFirestore({
            ...log,
            syncedAt: new Date().toISOString()
          });
          const actRef = doc(db, 'activityLogs', log.id);
          const audRef = doc(db, 'auditLogs', log.id);
          batch.set(actRef, sanitized, { merge: true });
          batch.set(audRef, sanitized, { merge: true });
        }

        try {
          await batch.commit();
          flushedCount += chunk.length;
        } catch (batchErr: any) {
          console.warn('[FirestoreSync] Batch commit error during log flush:', batchErr?.message || batchErr);
          remaining.push(...chunk);
        }
      }
    } finally {
      this.isFlushingLogs = false;
    }

    this.savePendingAuditLogs(remaining);
    this.updateStatus({ 
      pendingAuditLogsCount: remaining.length,
      lastSyncedAt: flushedCount > 0 ? new Date() : this.status.lastSyncedAt,
      error: null 
    });

    if (flushedCount > 0) {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mobileshop_pending_audit_flushed', { 
          detail: { flushed: flushedCount, remaining: remaining.length } 
        }));
      }
      console.log(`[FirestoreSync] Successfully flushed ${flushedCount} pending audit logs to Firestore. (${remaining.length} remaining)`);
    }

    return { flushed: flushedCount, remaining: remaining.length };
  }

  public async syncAuditLogs(logs: AuditLogEntry[]): Promise<void> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      logs.slice(0, 50).forEach(l => this.queuePendingAuditLog(l));
      return;
    }

    if (!FirebaseAuthService.isAuthenticated()) {
      logs.slice(0, 50).forEach(l => this.queuePendingAuditLog(l));
      return;
    }

    try {
      const CHUNK_SIZE = 225; // 2 writes per log (activityLogs + auditLogs) = 450 ops per batch
      for (let i = 0; i < logs.length; i += CHUNK_SIZE) {
        const chunk = logs.slice(i, i + CHUNK_SIZE);
        const batch = writeBatch(db);
        for (const item of chunk) {
          if (!item?.id) continue;
          const sanitized = sanitizeAuditLogForFirestore({
            ...item,
            syncedAt: new Date().toISOString()
          });
          const actRef = doc(db, 'activityLogs', item.id);
          const audRef = doc(db, 'auditLogs', item.id);
          batch.set(actRef, sanitized, { merge: true });
          batch.set(audRef, sanitized, { merge: true });
        }
        await batch.commit();
      }
      this.updateStatus({ lastSyncedAt: new Date(), error: null });
    } catch (err: any) {
      console.warn('[FirestoreSync] syncAuditLogs encountered error, saving to pending_audit_logs queue:', err?.message || err);
      logs.slice(0, 50).forEach(l => this.queuePendingAuditLog(l));
    }
  }

  public async syncAnnouncements(announcements: Announcement[]): Promise<void> {
    await this.batchWriteCollection('announcements', announcements, a => a.id);
  }

  public async syncChatChannels(channels: ChatChannel[]): Promise<void> {
    await this.batchWriteCollection('chatChannels', channels, c => c.id);
  }

  public async syncChatMessages(messages: ChatMessage[]): Promise<void> {
    await this.batchWriteCollection('chatMessages', messages, m => m.id);
  }

  public async syncPersonalWallets(wallets: PersonalWallet[]): Promise<void> {
    await this.batchWriteCollection('personalWallets', wallets, w => w.id);
  }

  public async syncPersonalTransactions(txs: PersonalTransaction[]): Promise<void> {
    await this.batchWriteCollection('personalTransactions', txs, t => t.id);
  }

  public async syncPersonalBudgets(budgets: PersonalBudget[]): Promise<void> {
    await this.batchWriteCollection('personalBudgets', budgets, b => b.id);
  }

  public async syncPersonalGoals(goals: PersonalSavingsGoal[]): Promise<void> {
    await this.batchWriteCollection('personalGoals', goals, g => g.id);
  }

  public async syncPersonalDebts(debts: PersonalDebtIOU[]): Promise<void> {
    await this.batchWriteCollection('personalDebts', debts, d => d.id);
  }

  public async syncFacebookPosts(posts: FacebookAdPostRecord[]): Promise<void> {
    await this.batchWriteCollection('facebookPosts', posts, p => p.id);
  }

  // ==========================================
  // BATCH BULK ACTIONS (MANUAL PUSH / PULL)
  // ==========================================

  private async batchWriteCollection<T>(
    collectionName: string,
    items: T[],
    getId: (item: T) => string
  ): Promise<number> {
    if (!items || items.length === 0) return 0;
    
    const CHUNK_SIZE = 400; // Well within Firestore 500 operation limit
    for (let i = 0; i < items.length; i += CHUNK_SIZE) {
      const chunk = items.slice(i, i + CHUNK_SIZE);
      const batch = writeBatch(db);
      for (const item of chunk) {
        const docId = getId(item);
        if (!docId) continue;
        const ref = doc(db, collectionName, String(docId));
        batch.set(ref, sanitizeForFirestore({
          ...item,
          syncedAt: new Date().toISOString(),
        }), { merge: true });
      }
      await batch.commit();
    }
    return items.length;
  }

  /**
   * Pushes ALL 25 local storage collections to Firestore database
   */
  public async pushAllToFirestore(): Promise<{ success: boolean; message: string; details?: any }> {
    if (!FirebaseAuthService.isAuthenticated()) {
      return { success: false, message: 'Must be authenticated with Firebase to sync.' };
    }

    this.updateStatus({ isSyncing: true, error: null });

    try {
      const settings = StorageService.getSettings();
      const products = StorageService.getProducts();
      const sales = StorageService.getSales();
      const creditSales = StorageService.getCreditSales();
      const purchases = StorageService.getPurchases();
      const customers = StorageService.getCustomers();
      const expenses = StorageService.getExpenses();
      const expenseCategories = StorageService.getExpenseCategories();
      const suppliers = StorageService.getSuppliers();
      const staffUsers = StorageService.getStaffUsers();
      const rolePermissions = StorageService.getRolePermissions();
      const cashDrawer = StorageService.getCashDrawer();
      const preOrders = StorageService.getPreOrders();
      const stockAdjustments = StorageService.getStockAdjustments();
      const priceChanges = StorageService.getPriceChanges();
      const stockAudits = StorageService.getStockAudits();
      const damageLogs = StorageService.getDamageLogs();
      const announcements = StorageService.getAnnouncements();
      const chatChannels = StorageService.getChatChannels();
      const chatMessages = StorageService.getChatMessages();
      const personalWallets = StorageService.getPersonalWallets();
      const personalTransactions = StorageService.getPersonalTransactions();
      const personalBudgets = StorageService.getPersonalBudgets();
      const personalGoals = StorageService.getPersonalSavingsGoals();
      const personalDebts = StorageService.getPersonalDebts();
      const facebookPosts = StorageService.getFacebookPosts();

      // 1. Settings (Global doc)
      await setDoc(doc(db, 'settings', 'global'), sanitizeForFirestore({
        ...settings,
        lastSyncedAt: new Date().toISOString(),
      }), { merge: true });

      // 2. Expense Categories (Global doc)
      await setDoc(doc(db, 'expenseCategories', 'global'), sanitizeForFirestore({
        categories: expenseCategories,
        lastSyncedAt: new Date().toISOString(),
      }), { merge: true });

      // 3. Role Permissions (Global doc)
      await setDoc(doc(db, 'rolePermissions', 'global'), sanitizeForFirestore({
        permissions: rolePermissions,
        lastSyncedAt: new Date().toISOString(),
      }), { merge: true });

      // 4. Cash Drawer (Current doc)
      await setDoc(doc(db, 'cashDrawer', 'current'), sanitizeForFirestore({
        ...cashDrawer,
        lastSyncedAt: new Date().toISOString(),
      }), { merge: true });

      // 5. Batch writes for collections
      await this.batchWriteCollection('products', products, p => p.id);
      await this.batchWriteCollection(
        'sales',
        sales.map(s => ({ ...s, archived: s.status === 'voided' ? true : Boolean(s.archived) })),
        s => s.id
      );
      await this.batchWriteCollection('creditSales', creditSales, cs => cs.id);
      await this.batchWriteCollection('purchases', purchases, p => p.id);
      await this.batchWriteCollection('customers', customers, c => c.id);
      await this.batchWriteCollection('expenses', expenses, e => e.id);
      await this.batchWriteCollection('suppliers', suppliers, s => s.id);
      await this.batchWriteCollection('staffUsers', staffUsers, u => u.id);
      await this.batchWriteCollection('preOrders', preOrders, po => po.id);
      await this.batchWriteCollection('stockAdjustments', stockAdjustments, sa => sa.id);
      await this.batchWriteCollection('priceChanges', priceChanges, pc => pc.id);
      await this.batchWriteCollection('stockAudits', stockAudits, sa => sa.id);
      await this.batchWriteCollection('damageLogs', damageLogs, dl => dl.id);
      await this.batchWriteCollection('announcements', announcements, a => a.id);
      await this.batchWriteCollection('chatChannels', chatChannels, cc => cc.id);
      await this.batchWriteCollection('chatMessages', chatMessages, cm => cm.id);
      await this.batchWriteCollection('personalWallets', personalWallets, pw => pw.id);
      await this.batchWriteCollection('personalTransactions', personalTransactions, pt => pt.id);
      await this.batchWriteCollection('personalBudgets', personalBudgets, pb => pb.id);
      await this.batchWriteCollection('personalGoals', personalGoals, pg => pg.id);
      await this.batchWriteCollection('personalDebts', personalDebts, pd => pd.id);
      await this.batchWriteCollection('facebookPosts', facebookPosts, fp => fp.id);
      const auditLogs = StorageService.getAuditLogs();
      await this.syncAuditLogs(auditLogs);

      const locations = StorageService.getLocations();
      await this.syncLocations(locations);
      const branchInventory = StorageService.getBranchInventoryList();
      await this.syncBranchInventoryList(branchInventory);
      const stockTransfers = StorageService.getStockTransfers();
      await this.syncStockTransfers(stockTransfers);

      const totalCount = products.length + sales.length + creditSales.length + purchases.length +
        customers.length + expenses.length + suppliers.length + staffUsers.length + preOrders.length +
        stockAdjustments.length + priceChanges.length + stockAudits.length + damageLogs.length +
        announcements.length + chatMessages.length + personalWallets.length + personalTransactions.length + auditLogs.length;

      this.updateStatus({ 
        isSyncing: false, 
        lastSyncedAt: new Date(), 
        isConnected: true, 
        error: null 
      });

      return { 
        success: true, 
        message: `Successfully synchronized all collections to Firestore! (${totalCount} total documents across 25 database collections: ${products.length} products, ${sales.length} sales, ${creditSales.length} credit sales, ${purchases.length} purchases, ${customers.length} customers, ${expenses.length} expenses, ${preOrders.length} pre-orders, ${staffUsers.length} staff, ${suppliers.length} suppliers)` 
      };
    } catch (err: any) {
      console.error('[FirestoreSync] Push failed:', err);
      this.updateStatus({ isSyncing: false, error: err.message });
      return { success: false, message: err.message || 'Failed to sync with Firebase' };
    }
  }

  /**
   * Clears test and demo transactional data from Firestore while preserving
   * store settings, expense categories, role permissions, and staff accounts.
   */
  public async clearFirestoreTestData(): Promise<{ success: boolean; deletedCount: number; message: string }> {
    if (!FirebaseAuthService.isAuthenticated()) {
      return { success: false, deletedCount: 0, message: 'Not authenticated with Firebase. Please sign in to clear cloud database.' };
    }

    this.updateStatus({ isSyncing: true, error: null });

    const collectionsToClear = [
      'products',
      'sales',
      'creditSales',
      'purchases',
      'customers',
      'suppliers',
      'expenses',
      'preOrders',
      'stockAdjustments',
      'priceChanges',
      'stockAudits',
      'damageLogs',
      'chatMessages',
      'personalWallets',
      'personalTransactions',
      'personalBudgets',
      'personalGoals',
      'personalDebts',
      'facebookPosts',
      'activityLogs',
      'auditLogs',
    ];

    try {
      let totalDeleted = 0;
      this.isProcessingRemoteSnapshot = true;

      // Clear local pending audit log queue so wiped test logs are not re-queued
      this.savePendingAuditLogs([]);

      for (const colName of collectionsToClear) {
        try {
          const snap = await getDocs(collection(db, colName));
          if (!snap.empty) {
            const docs = snap.docs;
            const CHUNK_SIZE = 400;
            for (let i = 0; i < docs.length; i += CHUNK_SIZE) {
              const chunk = docs.slice(i, i + CHUNK_SIZE);
              const batch = writeBatch(db);
              chunk.forEach(d => batch.delete(d.ref));
              await batch.commit();
              totalDeleted += chunk.length;
            }
          }
        } catch (colErr: any) {
          console.warn(`[FirestoreSync] Error clearing collection ${colName}:`, colErr?.message || colErr);
        }
      }

      // Reset cash drawer doc in Firestore to zeroed closed state
      try {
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
        await setDoc(doc(db, 'cashDrawer', 'current'), sanitizeForFirestore({
          ...cleanDrawer,
          lastSyncedAt: new Date().toISOString(),
        }));
      } catch (drawerErr) {
        console.warn('[FirestoreSync] Error resetting cash drawer in Firestore:', drawerErr);
      }

      // Ensure preserved settings, staff accounts, permissions & expense categories stay synced
      const settings = StorageService.getSettings();
      const staffUsers = StorageService.getStaffUsers();
      const rolePerms = StorageService.getRolePermissions();
      const expenseCats = StorageService.getExpenseCategories();

      await setDoc(doc(db, 'settings', 'global'), sanitizeForFirestore({
        ...settings,
        isFreshDatabase: true,
        lastSyncedAt: new Date().toISOString(),
      }), { merge: true });

      await setDoc(doc(db, 'expenseCategories', 'global'), sanitizeForFirestore({
        categories: expenseCats,
        lastSyncedAt: new Date().toISOString(),
      }), { merge: true });

      await setDoc(doc(db, 'rolePermissions', 'global'), sanitizeForFirestore({
        permissions: rolePerms,
        lastSyncedAt: new Date().toISOString(),
      }), { merge: true });

      await this.batchWriteCollection('staffUsers', staffUsers, u => u.id);

      // Seed initialization log in auditLogs and activityLogs (with native Firestore Timestamp expireAt for TTL)
      const auditLog = StorageService.getAuditLogs();
      if (auditLog.length > 0) {
        await this.syncAuditLogs(auditLog);
      }

      this.isProcessingRemoteSnapshot = false;
      this.updateStatus({ 
        isSyncing: false, 
        lastSyncedAt: new Date(), 
        isConnected: true, 
        error: null 
      });

      return {
        success: true,
        deletedCount: totalDeleted,
        message: `Successfully wiped ${totalDeleted} test documents from Firestore. Store profile and admin accounts remain intact.`
      };
    } catch (err: any) {
      this.isProcessingRemoteSnapshot = false;
      console.error('[FirestoreSync] Clear test data failed:', err);
      this.updateStatus({ isSyncing: false, error: err?.message || 'Failed to clear Firestore' });
      return { success: false, deletedCount: 0, message: err?.message || 'Error clearing Firestore collections' };
    }
  }

  /**
   * Pulls remote data from ALL collections in Firestore to local storage
   */
  public async pullAllFromFirestore(): Promise<{ success: boolean; count: number; details?: any }> {
    if (!FirebaseAuthService.isAuthenticated()) {
      return { success: false, count: 0 };
    }

    this.updateStatus({ isSyncing: true, error: null });

    try {
      let count = 0;
      this.isProcessingRemoteSnapshot = true;

      // 1. Pull Settings
      try {
        const settingsSnap = await getDoc(doc(db, 'settings', 'global'));
        if (settingsSnap.exists()) {
          const remoteSettings = settingsSnap.data() as ShopSettings;
          if (remoteSettings && remoteSettings.shopName) {
            const current = StorageService.getSettings();
            const merged = this.mergeSettingsSafely(current, remoteSettings);
            StorageService.saveSettings(merged, false);
            count += 1;
          }
        }
      } catch (err) {
        console.warn('[FirestoreSync] Settings pull:', err);
      }

      // 2. Pull Expense Categories
      try {
        const catSnap = await getDoc(doc(db, 'expenseCategories', 'global'));
        if (catSnap.exists()) {
          const categories = catSnap.data()?.categories as ExpenseCategoryItem[];
          if (Array.isArray(categories)) {
            StorageService.saveExpenseCategories(categories, false);
            count += categories.length;
          }
        }
      } catch (err) {
        console.warn('[FirestoreSync] Expense categories pull:', err);
      }

      // 3. Pull Role Permissions
      try {
        const permSnap = await getDoc(doc(db, 'rolePermissions', 'global'));
        if (permSnap.exists()) {
          const perms = permSnap.data()?.permissions as Record<any, any>;
          if (perms) {
            StorageService.saveRolePermissions(perms, false);
            count += 1;
          }
        }
      } catch (err) {
        console.warn('[FirestoreSync] Role permissions pull:', err);
      }

      // 4. Pull Cash Drawer
      try {
        const drawerSnap = await getDoc(doc(db, 'cashDrawer', 'current'));
        if (drawerSnap.exists()) {
          const remoteDrawer = drawerSnap.data() as CashDrawerRecord;
          if (remoteDrawer && (remoteDrawer.openingFloat !== undefined || remoteDrawer.status !== undefined)) {
            StorageService.saveCashDrawer(remoteDrawer, false);
            count += 1;
          }
        }
      } catch (err) {
        console.warn('[FirestoreSync] Cash drawer pull:', err);
      }

      // Helper for collection pulls - strictly replaces local state
      const pullCollection = async <T>(
        colName: string, 
        saver: (items: T[]) => void
      ) => {
        try {
          const snap = await getDocs(collection(db, colName));
          const items: T[] = [];
          if (!snap.empty) {
            snap.forEach(d => {
              const data = d.data() as T;
              if (data) {
                if (typeof data === 'object' && !(data as any).id) {
                  (data as any).id = d.id;
                }
                items.push(data);
              }
            });
          }
          // Strictly replace local state with items (even if empty [])
          saver(items);
          count += items.length;
        } catch (err) {
          console.warn(`[FirestoreSync] ${colName} pull:`, err);
        }
      };

      // Pull all remaining collections - strictly replacing local state with fetched data
      await pullCollection<Product>('products', items => {
        const filtered = items.filter(p => !isMockProduct(p));
        StorageService.saveProducts(filtered, false);
      });
      await pullCollection<Sale>('sales', items => StorageService.saveSales(items, false));
      await pullCollection<CreditSaleRecord>('creditSales', items => StorageService.saveCreditSales(items, false));
      await pullCollection<PurchaseRecord>('purchases', items => StorageService.savePurchases(items, false));
      await pullCollection<Customer>('customers', items => StorageService.saveCustomers(items, false));
      await pullCollection<ExpenseRecord>('expenses', items => StorageService.saveExpenses(items, false));
      await pullCollection<Supplier>('suppliers', items => StorageService.saveSuppliers(items, false));
      await pullCollection<StaffUser>('staffUsers', items => {
        const clean = items.filter(u => !isMockStaffUser(u));
        if (clean.length > 0) {
          StorageService.saveStaffUsers(clean, false);
        }
      });
      await pullCollection<PreOrder>('preOrders', items => StorageService.savePreOrders(items, false));
      await pullCollection<StockAdjustment>('stockAdjustments', items => StorageService.saveStockAdjustments(items, false));
      await pullCollection<PriceChangeRecord>('priceChanges', items => StorageService.savePriceChanges(items, false));
      await pullCollection<StockAuditSession>('stockAudits', items => StorageService.saveStockAudits(items, false));
      await pullCollection<DamageLog>('damageLogs', items => StorageService.saveDamageLogs(items, false));
      await pullCollection<Announcement>('announcements', items => StorageService.saveAnnouncements(items, false));
      await pullCollection<ChatChannel>('chatChannels', items => StorageService.saveChatChannels(items, false));
      await pullCollection<ChatMessage>('chatMessages', items => StorageService.saveChatMessages(items, false));
      await pullCollection<PersonalWallet>('personalWallets', items => StorageService.savePersonalWallets(items, false));
      await pullCollection<PersonalTransaction>('personalTransactions', items => StorageService.savePersonalTransactions(items, false));
      await pullCollection<PersonalBudget>('personalBudgets', items => StorageService.savePersonalBudgets(items, false));
      await pullCollection<PersonalSavingsGoal>('personalGoals', items => StorageService.savePersonalSavingsGoals(items, false));
      await pullCollection<PersonalDebtIOU>('personalDebts', items => StorageService.savePersonalDebts(items, false));
      await pullCollection<FacebookAdPostRecord>('facebookPosts', items => StorageService.saveFacebookPosts(items, false));
      await pullCollection<AuditLogEntry>('auditLogs', items =>
        StorageService.saveAuditLogs(
          items.map(item => normalizeAuditLogFromFirestore(item, item.id)),
          false
        )
      );

      await pullCollection<StoreLocation>('locations', items => {
        const deletedIds = new Set(StorageService.getDeletedLocationIds());
        const valid = (items || []).filter(l => l && l.id && !deletedIds.has(l.id));
        if (valid.length > 0) {
          StorageService.saveLocations(valid, false);
        }
      });
      await pullCollection<BranchInventory>('branch_inventory', items => StorageService.saveBranchInventoryList(items, false));
      await pullCollection<StockTransfer>('stock_transfers', items => StorageService.saveStockTransfers(items, false));

      this.isProcessingRemoteSnapshot = false;

      this.updateStatus({ 
        isSyncing: false, 
        lastSyncedAt: new Date(), 
        isConnected: true, 
        error: null 
      });

      return { success: true, count };
    } catch (err: any) {
      this.isProcessingRemoteSnapshot = false;
      console.error('[FirestoreSync] Pull failed:', err);
      this.updateStatus({ isSyncing: false, error: err.message });
      return { success: false, count: 0 };
    }
  }
}

export const firestoreSync = FirestoreSyncService.getInstance();
