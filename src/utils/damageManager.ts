import {
  Product,
  DamageLog,
  ItemInventoryStatus,
  DamageReason,
  DamagePhase,
  DamageDispositionAction,
  RmaResolutionOutcome,
  ExpenseRecord,
  StockAdjustment,
  ImeiPair,
} from '../types';
import { StorageService } from './storage';
import { firestoreSync } from '../services/firestoreSyncService';
import { toMmtDateString } from './formatters';
import { AuditLogger } from './auditLogger';

export const VALID_DAMAGE_REASONS: DamageReason[] = [
  'Out-of-box failure',
  'Dropped in store',
  'Water damage',
  'Customer return',
  'Screen cracked / Display defect',
  'Water / Liquid damage',
  'Customer return defect',
  'Transit / Delivery damage',
  'Cosmetic blemish / Scratches',
  'Battery defect / Swelling',
  'Motherboard / Power failure',
  'Other',
];

const NON_SELLABLE_PAIR_STATUSES = new Set([
  'Quarantined',
  'Pending RMA',
  'Written-Off',
  'In Transit',
  'Reserved',
  'Sold',
  'RMA Resolved',
]);

const TERMINAL_LOG_STATUSES = new Set<ItemInventoryStatus>([
  'Written-Off',
  'Available',
  'RMA Resolved',
]);

export interface BranchSellableInfo {
  locationId: string;
  sellableStock: number;
  sellablePairs: ImeiPair[];
  sellableImeis: string[];
}

/**
 * Computes active-branch sellable stock and branch-owned sellable IMEIs for a product.
 * Enforces Odoo multi-branch isolation (`_check_company_auto`) and excludes Quarantined,
 * Pending RMA, Written-Off, In Transit, Reserved, and Sold serials.
 */
export function getBranchSellableInfo(product: Product, locationIdOverride?: string): BranchSellableInfo {
  const locId = locationIdOverride || StorageService.getActiveLocationId();
  const branchRec = StorageService.getBranchProductStock(product.id, locId);
  const globalStock = Math.max(0, Number(product.stock) || 0);

  let branchSellable = globalStock;
  if (branchRec) {
    const onHand = Math.max(0, Number(branchRec.onHandStock) || 0);
    const reserved = Math.max(0, Number(branchRec.reservedStock) || 0);
    const avail = branchRec.availableStock !== undefined
      ? Math.max(0, Number(branchRec.availableStock) || 0)
      : Math.max(0, onHand - reserved);
    branchSellable = Math.min(globalStock, avail);
  }

  const quarantinedSet = new Set(
    (product.quarantinedImeis || []).map(im => String(im).trim()).filter(Boolean)
  );

  const sellablePairs = (product.imeiPairs || []).filter(pair => {
    const im1 = String(pair.imei1 || '').trim();
    const im2 = String(pair.imei2 || '').trim();
    if (!im1) return false;
    if (quarantinedSet.has(im1) || (im2 && quarantinedSet.has(im2))) return false;
    if (pair.status && NON_SELLABLE_PAIR_STATUSES.has(pair.status)) return false;
    if (pair.locationId && pair.locationId !== locId) return false;
    return true;
  });

  const pairImeis = sellablePairs.map(p => p.imei1);
  const legacySellableImeis =
    sellablePairs.length > 0
      ? pairImeis
      : (product.imeiList || []).filter(im => {
          const clean = String(im || '').trim();
          return Boolean(clean) && !quarantinedSet.has(clean);
        });

  return {
    locationId: locId,
    sellableStock: branchSellable,
    sellablePairs,
    sellableImeis: Array.from(new Set(legacySellableImeis)),
  };
}

export interface QuarantineParams {
  productId: string;
  serialOrImei?: string; // Specific IMEI or Serial number for serialized devices
  imei2?: string;
  reporterName: string;
  notes?: string;
  quarantinedQuantity?: number; // Defaults to 1 unit
  locationId?: string;
}

export interface AssessmentParams {
  logId: string;
  damageReason: DamageReason;
  photoProof?: string;
  assessmentNotes?: string;
  assessedBy: string;
}

export interface DispositionRmaParams {
  logId: string;
  vendorName: string;
  vendorContact?: string;
  rmaTrackingNumber?: string;
  rmaNotes?: string;
  resolvedBy: string;
}

export interface ResolvePendingRmaParams {
  logId: string;
  outcome: RmaResolutionOutcome;
  replacementImei?: string;
  replacementImei2?: string;
  creditAmount?: number;
  resolutionNotes?: string;
  resolvedBy: string;
}

export interface DispositionWriteOffParams {
  logId: string;
  scrapReason?: string;
  authorizedBy: string;
}

export interface DispositionBStockParams {
  logId: string;
  newDiscountedPrice: number;
  bStockCondition?: string; // e.g. "Open-Box/Refurbished"
  bStockNotes?: string;
  resolvedBy: string;
}

/**
 * Generates a human-readable sequential Damage Log number (e.g. DMG-2026-0001)
 */
export function generateDamageLogNumber(): string {
  const logs = StorageService.getDamageLogs();
  const year = new Date().getFullYear();
  const yearPrefix = `DMG-${year}-`;

  const currentNumbers = logs
    .map(l => l.logNumber)
    .filter(num => num && num.startsWith(yearPrefix))
    .map(num => parseInt(num.replace(yearPrefix, ''), 10))
    .filter(n => !isNaN(n));

  const nextNum = currentNumbers.length > 0 ? Math.max(...currentNumbers) + 1 : 1;
  return `${yearPrefix}${String(nextNum).padStart(4, '0')}`;
}

// =========================================================================
// PHASE 1: QUARANTINE (ISOLATION)
// Allows a staff member to select an item (via serial number or barcode)
// and change its status from "Available" to "Quarantined".
// Immediately deducts this item from active branch sellable inventory & syncs atomically.
// =========================================================================
export function quarantineItem(params: QuarantineParams): {
  success: boolean;
  log?: DamageLog;
  updatedProduct?: Product;
  error?: string;
} {
  const products = StorageService.getProducts();
  const productIndex = products.findIndex(p => p.id === params.productId);

  if (productIndex === -1) {
    return { success: false, error: 'Product not found in inventory.' };
  }

  const product = { ...products[productIndex] };
  const activeLocId = params.locationId || StorageService.getActiveLocationId();
  const branchInfo = getBranchSellableInfo(product, activeLocId);
  const qtyToQuarantine = Math.max(1, Math.round(Number(params.quarantinedQuantity) || 1));

  // Enforce branch-scoped sellable stock check
  if (branchInfo.sellableStock < qtyToQuarantine) {
    return {
      success: false,
      error: `Cannot quarantine ${qtyToQuarantine} unit(s): "${product.name}" only has ${branchInfo.sellableStock} sellable unit(s) available in this branch.`,
    };
  }

  const previousStock = product.stock;
  const newStock = Math.max(0, product.stock - qtyToQuarantine);
  const previousQuarantined = product.quarantinedStock || 0;

  // Handle Serialized Items / IMEI pairs with branch & status guards
  let matchedPair: ImeiPair | undefined;
  const cleanSerial = params.serialOrImei ? params.serialOrImei.trim() : '';
  if (cleanSerial) {
    if ((product.quarantinedImeis || []).includes(cleanSerial)) {
      return {
        success: false,
        error: `IMEI "${cleanSerial}" is already Quarantined.`,
      };
    }

    if (product.imeiPairs && product.imeiPairs.length > 0) {
      const pairIdx = product.imeiPairs.findIndex(
        p => p.imei1 === cleanSerial || p.imei2 === cleanSerial
      );
      if (pairIdx !== -1) {
        matchedPair = product.imeiPairs[pairIdx];
        if (matchedPair.status && NON_SELLABLE_PAIR_STATUSES.has(matchedPair.status)) {
          return {
            success: false,
            error: `Cannot quarantine IMEI "${cleanSerial}": current status is "${matchedPair.status}".`,
          };
        }
        if (matchedPair.locationId && matchedPair.locationId !== activeLocId) {
          return {
            success: false,
            error: `Cannot quarantine IMEI "${cleanSerial}": this unit belongs to another branch (${matchedPair.locationName || matchedPair.locationId}).`,
          };
        }
        const updatedPairs = [...product.imeiPairs];
        updatedPairs[pairIdx] = {
          ...updatedPairs[pairIdx],
          status: 'Quarantined',
        };
        product.imeiPairs = updatedPairs;
      }
    }

    const currentQuarantinedImeis = new Set(product.quarantinedImeis || []);
    currentQuarantinedImeis.add(cleanSerial);
    if (matchedPair?.imei2) {
      currentQuarantinedImeis.add(matchedPair.imei2);
    }
    product.quarantinedImeis = Array.from(currentQuarantinedImeis);

    if (product.imeiList) {
      product.imeiList = product.imeiList.filter(
        im => im !== cleanSerial && (!matchedPair?.imei2 || im !== matchedPair.imei2)
      );
    }
  }

  // Hybrid Costing: use per-IMEI costPrice when present
  const unitCost =
    matchedPair?.costPrice && matchedPair.costPrice > 0
      ? matchedPair.costPrice
      : product.costPrice;
  const totalCostImpact = Math.round(unitCost * qtyToQuarantine);

  product.stock = newStock;
  product.quarantinedStock = previousQuarantined + qtyToQuarantine;
  if (product.stock === 0) {
    product.itemStatus = 'Quarantined';
  }

  const nowIso = new Date().toISOString();
  const activeLocName = StorageService.getLocations().find(l => l.id === activeLocId)?.name;

  const newLog: DamageLog = {
    id: `dmg-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    logNumber: generateDamageLogNumber(),
    productId: product.id,
    productName: product.name,
    brand: product.brand,
    category: product.category,
    subCategory: product.subCategory,
    sku: product.sku,
    barcode: product.barcode,
    serialOrImei: cleanSerial || (matchedPair ? matchedPair.imei1 : undefined),
    imei2: params.imei2 || (matchedPair ? matchedPair.imei2 : undefined),
    costImpact: totalCostImpact,
    originalSellingPrice: Math.round(product.sellingPrice * qtyToQuarantine),
    quarantinedQuantity: qtyToQuarantine,
    locationId: activeLocId,
    locationName: activeLocName,
    status: 'Quarantined',
    phase: 'quarantine',
    reportedAt: nowIso,
    reportedBy: params.reporterName || 'Staff Member',
    quarantineNotes: params.notes || '',
  };

  const stockAdjustment: StockAdjustment = {
    id: `adj-dmg-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    productId: product.id,
    productName: product.name,
    type: 'reduce',
    quantityChange: -qtyToQuarantine,
    previousStock,
    newStock,
    reason: 'damaged',
    reasonNotes: `Quarantined ${qtyToQuarantine} unit(s)${newLog.serialOrImei ? ` (SN/IMEI: ${newLog.serialOrImei})` : ''} by ${params.reporterName}. Deducted from active sellable inventory. Cost impact: ${totalCostImpact}. Log: ${newLog.logNumber}`,
    timestamp: nowIso,
    adjustedBy: params.reporterName || 'Staff Member',
    imeiList: newLog.serialOrImei ? [newLog.serialOrImei] : undefined,
  };

  // Persist locally (triggerSync = false on product so R5 syncProduct never races with atomic transaction)
  StorageService.saveProduct(product, params.reporterName, false);
  try {
    StorageService.updateBranchStock(product.id, activeLocId, -qtyToQuarantine, 0, false);
  } catch (e) {
    console.warn('Failed to update local branch stock during quarantine:', e);
  }
  StorageService.addDamageLog(newLog);
  StorageService.recordStockAdjustment(stockAdjustment);

  const deviceUnitUpdates = [newLog.serialOrImei, newLog.imei2]
    .filter(Boolean)
    .map(im => ({
      imei: String(im),
      productId: product.id,
      productName: product.name,
      locationId: activeLocId,
      status: 'quarantined' as const,
    }));

  // Atomic Firestore sync (bypasses R5 generic catalog strip safely)
  firestoreSync
    .executeAtomicDamageMutation({
      product,
      branchDeltas: [
        {
          productId: product.id,
          locationId: activeLocId,
          delta: -qtyToQuarantine,
          fallbackStock: previousStock,
        },
      ],
      deviceUnitUpdates,
      damageLog: newLog,
      stockAdjustment,
      auditSummary: `Quarantined ${qtyToQuarantine} unit(s) of ${product.name}${newLog.serialOrImei ? ` [${newLog.serialOrImei}]` : ''} (${newLog.logNumber})`,
      staffName: params.reporterName,
    })
    .catch(err => console.warn('[DamageManager] Atomic quarantine cloud sync error:', err));

  AuditLogger.log({
    actionType: 'DAMAGE_QUARANTINED',
    category: 'inventory',
    severity: 'warning',
    summary: `Quarantined ${qtyToQuarantine} unit(s) of ${product.name}${newLog.serialOrImei ? ` [IMEI: ${newLog.serialOrImei}]` : ''} (${newLog.logNumber})`,
    details: {
      targetId: product.id,
      targetName: product.name,
      invoiceNumber: newLog.logNumber,
      previousValue: previousStock,
      newValue: newStock,
      quantityChange: -qtyToQuarantine,
      amount: totalCostImpact,
      locationId: activeLocId,
      notes: params.notes || undefined,
    },
  });

  return {
    success: true,
    log: newLog,
    updatedProduct: product,
  };
}

// =========================================================================
// PHASE 2: ASSESSMENT & LOGGING FORM
// =========================================================================
export function assessDamageLog(params: AssessmentParams): {
  success: boolean;
  updatedLog?: DamageLog;
  error?: string;
} {
  const logs = StorageService.getDamageLogs();
  const logIndex = logs.findIndex(l => l.id === params.logId);

  if (logIndex === -1) {
    return { success: false, error: 'Damage log not found.' };
  }

  const log = { ...logs[logIndex] };

  if (TERMINAL_LOG_STATUSES.has(log.status)) {
    return {
      success: false,
      error: `Cannot edit assessment: Log #${log.logNumber} is already closed with status "${log.status}".`,
    };
  }

  if (!VALID_DAMAGE_REASONS.includes(params.damageReason)) {
    return { success: false, error: 'Invalid damage reason selected.' };
  }

  log.damageReason = params.damageReason;
  if (params.photoProof !== undefined) {
    log.photoProof = params.photoProof || undefined;
  }
  log.assessmentNotes = params.assessmentNotes || '';
  log.assessedAt = new Date().toISOString();
  log.assessedBy = params.assessedBy || 'Store Manager';
  if (log.phase === 'quarantine') {
    log.phase = 'assessment';
  }

  logs[logIndex] = log;
  StorageService.saveDamageLogs(logs);

  return { success: true, updatedLog: log };
}

// =========================================================================
// PHASE 3: FINAL DISPOSITION ACTIONS (STRICT ODOO STATE MACHINE)
// =========================================================================

/**
 * Resolution 1: Return to Vendor (RMA)
 */
export function executeDispositionRma(params: DispositionRmaParams): {
  success: boolean;
  updatedLog?: DamageLog;
  updatedProduct?: Product;
  error?: string;
} {
  const logs = StorageService.getDamageLogs();
  const logIndex = logs.findIndex(l => l.id === params.logId);
  if (logIndex === -1) return { success: false, error: 'Damage log not found.' };

  const log = { ...logs[logIndex] };

  // Strict State Guard: can only dispatch RMA from Quarantined
  if (log.status !== 'Quarantined') {
    return {
      success: false,
      error: `Cannot initiate RMA: Log #${log.logNumber} is already in "${log.status}" state.`,
    };
  }

  if (!params.vendorName.trim()) {
    return { success: false, error: 'Vendor name is required for RMA return.' };
  }

  const products = StorageService.getProducts();
  const prodIndex = products.findIndex(p => p.id === log.productId);
  const locId = log.locationId || StorageService.getActiveLocationId();

  log.status = 'Pending RMA';
  log.phase = 'disposed';
  log.dispositionAction = 'rma';
  log.dispositionDate = new Date().toISOString();
  log.dispositionBy = params.resolvedBy || 'Store Manager';
  log.rmaVendorName = params.vendorName.trim();
  log.rmaVendorContact = params.vendorContact?.trim() || '';
  log.rmaTrackingNumber = params.rmaTrackingNumber?.trim() || '';
  log.rmaNotes = params.rmaNotes?.trim() || '';

  let updatedProduct: Product | undefined;
  if (prodIndex !== -1) {
    const prod = { ...products[prodIndex] };
    if (log.serialOrImei && prod.imeiPairs) {
      const pairIdx = prod.imeiPairs.findIndex(
        p => p.imei1 === log.serialOrImei || p.imei2 === log.serialOrImei
      );
      if (pairIdx !== -1) {
        const updatedPairs = [...prod.imeiPairs];
        updatedPairs[pairIdx] = {
          ...updatedPairs[pairIdx],
          status: 'Pending RMA',
        };
        prod.imeiPairs = updatedPairs;
      }
    }
    StorageService.saveProduct(prod, params.resolvedBy, false);
    updatedProduct = prod;
  }

  logs[logIndex] = log;
  StorageService.saveDamageLogs(logs, false);

  const deviceUnitUpdates = [log.serialOrImei, log.imei2]
    .filter(Boolean)
    .map(im => ({
      imei: String(im),
      productId: log.productId,
      productName: log.productName,
      locationId: locId,
      status: 'pending_rma' as const,
    }));

  firestoreSync
    .executeAtomicDamageMutation({
      product: updatedProduct,
      deviceUnitUpdates,
      damageLog: log,
      auditSummary: `Dispatched ${log.logNumber} (${log.productName}) to Vendor RMA: ${log.rmaVendorName}`,
      staffName: params.resolvedBy,
    })
    .catch(err => console.warn('[DamageManager] Atomic RMA dispatch cloud sync error:', err));

  AuditLogger.log({
    actionType: 'DAMAGE_RESOLVED',
    category: 'inventory',
    severity: 'info',
    summary: `Dispatched ${log.logNumber} (${log.productName}) to Vendor RMA: ${log.rmaVendorName}`,
    details: {
      targetId: log.productId,
      targetName: log.productName,
      invoiceNumber: log.logNumber,
      supplierName: log.rmaVendorName,
      amount: log.costImpact,
      locationId: locId,
      notes: log.rmaTrackingNumber ? `Tracking: ${log.rmaTrackingNumber}` : log.rmaNotes || undefined,
    },
  });

  return { success: true, updatedLog: log, updatedProduct };
}

/**
 * Resolution 1B: Close / Complete a Pending Vendor RMA
 * - vendor_replaced_repaired: Vendor sent back repaired or replacement unit -> restore to branch stock & Available IMEI
 * - vendor_credit_refund: Vendor issued cash/credit refund -> release quarantinedStock with 0 inventory loss
 * - warranty_rejected: Vendor rejected warranty -> move back to Quarantined (Assessment) for Write-Off or B-Stock
 */
export function resolvePendingRma(params: ResolvePendingRmaParams): {
  success: boolean;
  updatedLog?: DamageLog;
  updatedProduct?: Product;
  error?: string;
} {
  const logs = StorageService.getDamageLogs();
  const logIndex = logs.findIndex(l => l.id === params.logId);
  if (logIndex === -1) return { success: false, error: 'Damage log not found.' };

  const log = { ...logs[logIndex] };
  if (log.status !== 'Pending RMA') {
    return {
      success: false,
      error: `Only logs in "Pending RMA" status can be resolved here (current status: "${log.status}").`,
    };
  }

  const qty = Math.max(1, Number(log.quarantinedQuantity) || 1);
  const locId = log.locationId || StorageService.getActiveLocationId();
  const nowIso = new Date().toISOString();
  const products = StorageService.getProducts();
  const prodIndex = products.findIndex(p => p.id === log.productId);
  const unitCost = qty > 0 ? Math.round((log.costImpact || 0) / qty) : 0;

  let updatedProduct: Product | undefined;
  let stockAdjustment: StockAdjustment | undefined;
  const branchDeltas: Array<{ productId: string; locationId: string; delta: number; fallbackStock?: number }> = [];
  const deviceUnitUpdates: Array<{
    imei: string;
    productId: string;
    productName: string;
    locationId: string;
    status: 'in_stock' | 'quarantined' | 'pending_rma' | 'written_off' | 'sold' | 'rma_replaced' | 'rma_refunded';
  }> = [];

  if (params.outcome === 'vendor_replaced_repaired') {
    const cleanNewImei1 = (params.replacementImei || log.serialOrImei || '').trim();
    const cleanNewImei2 = (params.replacementImei2 || log.imei2 || '').trim() || undefined;
    const isNewReplacementSerial = Boolean(
      params.replacementImei &&
      params.replacementImei.trim() &&
      params.replacementImei.trim() !== (log.serialOrImei || '').trim()
    );

    // Ensure replacement IMEI is not duplicated in active inventory
    if (isNewReplacementSerial && cleanNewImei1) {
      const duplicateHolder = products.find(p =>
        (p.imeiPairs || []).some(
          pr =>
            (pr.imei1 === cleanNewImei1 || pr.imei2 === cleanNewImei1) &&
            pr.status !== 'Sold' &&
            pr.status !== 'Written-Off'
        )
      );
      if (duplicateHolder) {
        return {
          success: false,
          error: `Replacement IMEI "${cleanNewImei1}" already exists in active inventory under "${duplicateHolder.name}".`,
        };
      }
    }

    if (prodIndex !== -1) {
      const prod = { ...products[prodIndex] };
      const prevStock = prod.stock;
      prod.stock = prevStock + qty;
      prod.quarantinedStock = Math.max(0, (prod.quarantinedStock || qty) - qty);
      prod.itemStatus = 'Available';

      // Remove original defective serial from quarantinedImeis
      if (log.serialOrImei) {
        prod.quarantinedImeis = (prod.quarantinedImeis || []).filter(
          im => im !== log.serialOrImei && (!log.imei2 || im !== log.imei2)
        );
      }

      if (cleanNewImei1) {
        // Remove old defective pair if present
        const filteredPairs = (prod.imeiPairs || []).filter(
          p =>
            p.imei1 !== log.serialOrImei &&
            p.imei2 !== log.serialOrImei &&
            p.imei1 !== cleanNewImei1
        );
        filteredPairs.push({
          imei1: cleanNewImei1,
          ...(cleanNewImei2 ? { imei2: cleanNewImei2 } : {}),
          status: 'Available',
          locationId: locId,
          costPrice: unitCost || prod.costPrice,
          receivedDate: nowIso,
        });
        prod.imeiPairs = filteredPairs;

        const nextList = (prod.imeiList || []).filter(im => im !== log.serialOrImei);
        if (!nextList.includes(cleanNewImei1)) nextList.push(cleanNewImei1);
        prod.imeiList = nextList;
      }

      StorageService.saveProduct(prod, params.resolvedBy, false);
      try {
        StorageService.updateBranchStock(prod.id, locId, qty, 0, false);
      } catch (e) {
        console.warn('Failed to update local branch stock on RMA return:', e);
      }

      branchDeltas.push({ productId: prod.id, locationId: locId, delta: qty, fallbackStock: prevStock });
      updatedProduct = prod;

      stockAdjustment = {
        id: `adj-rma-ret-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        productId: prod.id,
        productName: prod.name,
        type: 'add',
        quantityChange: qty,
        previousStock: prevStock,
        newStock: prod.stock,
        reason: 'restock',
        reasonNotes: `Vendor RMA Completed (${log.logNumber}): ${isNewReplacementSerial ? `Replaced with new IMEI ${cleanNewImei1}` : 'Repaired & returned to sellable stock'}. ${params.resolutionNotes || ''}`,
        timestamp: nowIso,
        adjustedBy: params.resolvedBy || 'Store Manager',
        imeiList: cleanNewImei1 ? [cleanNewImei1] : undefined,
      };
      StorageService.recordStockAdjustment(stockAdjustment);
    }

    if (isNewReplacementSerial && log.serialOrImei) {
      deviceUnitUpdates.push({
        imei: log.serialOrImei,
        productId: log.productId,
        productName: log.productName,
        locationId: locId,
        status: 'rma_replaced',
      });
    }
    if (cleanNewImei1) {
      deviceUnitUpdates.push({
        imei: cleanNewImei1,
        productId: log.productId,
        productName: log.productName,
        locationId: locId,
        status: 'in_stock',
      });
    }

    log.status = 'RMA Resolved';
    log.phase = 'disposed';
    log.rmaResolution = 'vendor_replaced_repaired';
    log.rmaResolvedAt = nowIso;
    log.rmaResolvedBy = params.resolvedBy || 'Store Manager';
    log.rmaReplacementImei = isNewReplacementSerial ? cleanNewImei1 : log.serialOrImei;
    log.rmaResolutionNotes = params.resolutionNotes?.trim() || 'Vendor replaced/repaired unit and returned to stock.';
  } else if (params.outcome === 'vendor_credit_refund') {
    if (prodIndex !== -1) {
      const prod = { ...products[prodIndex] };
      prod.quarantinedStock = Math.max(0, (prod.quarantinedStock || qty) - qty);
      if (log.serialOrImei) {
        prod.quarantinedImeis = (prod.quarantinedImeis || []).filter(
          im => im !== log.serialOrImei && (!log.imei2 || im !== log.imei2)
        );
        if (prod.imeiPairs) {
          prod.imeiPairs = prod.imeiPairs.filter(
            p => p.imei1 !== log.serialOrImei && p.imei2 !== log.serialOrImei
          );
        }
        if (prod.imeiList) {
          prod.imeiList = prod.imeiList.filter(im => im !== log.serialOrImei);
        }
      }
      if (prod.stock > 0) prod.itemStatus = 'Available';
      StorageService.saveProduct(prod, params.resolvedBy, false);
      updatedProduct = prod;
    }

    if (log.serialOrImei) {
      deviceUnitUpdates.push({
        imei: log.serialOrImei,
        productId: log.productId,
        productName: log.productName,
        locationId: locId,
        status: 'rma_refunded',
      });
    }

    log.status = 'RMA Resolved';
    log.phase = 'disposed';
    log.rmaResolution = 'vendor_credit_refund';
    log.rmaResolvedAt = nowIso;
    log.rmaResolvedBy = params.resolvedBy || 'Store Manager';
    log.rmaCreditAmount = Math.max(0, Math.round(Number(params.creditAmount ?? log.costImpact) || 0));
    log.rmaResolutionNotes = params.resolutionNotes?.trim() || 'Supplier credit note / cash refund received.';
  } else {
    // 'warranty_rejected': return to Quarantined (Phase 2/3) so manager can Write-Off or B-Stock cleanly
    if (prodIndex !== -1) {
      const prod = { ...products[prodIndex] };
      if (log.serialOrImei && prod.imeiPairs) {
        const pairIdx = prod.imeiPairs.findIndex(
          p => p.imei1 === log.serialOrImei || p.imei2 === log.serialOrImei
        );
        if (pairIdx !== -1) {
          const updatedPairs = [...prod.imeiPairs];
          updatedPairs[pairIdx] = { ...updatedPairs[pairIdx], status: 'Quarantined' };
          prod.imeiPairs = updatedPairs;
        }
      }
      StorageService.saveProduct(prod, params.resolvedBy, false);
      updatedProduct = prod;
    }

    if (log.serialOrImei) {
      deviceUnitUpdates.push({
        imei: log.serialOrImei,
        productId: log.productId,
        productName: log.productName,
        locationId: locId,
        status: 'quarantined',
      });
    }

    log.status = 'Quarantined';
    log.phase = 'assessment';
    log.dispositionAction = undefined;
    log.rmaResolution = 'warranty_rejected';
    log.rmaResolvedAt = nowIso;
    log.rmaResolvedBy = params.resolvedBy || 'Store Manager';
    log.rmaResolutionNotes = params.resolutionNotes?.trim() || 'Vendor rejected warranty claim. Returned to Quarantine for Write-Off or B-Stock.';
    log.assessmentNotes = [log.assessmentNotes, `[RMA Rejected] ${log.rmaResolutionNotes}`].filter(Boolean).join('\n');
  }

  logs[logIndex] = log;
  StorageService.saveDamageLogs(logs, false);

  firestoreSync
    .executeAtomicDamageMutation({
      product: updatedProduct,
      branchDeltas,
      deviceUnitUpdates,
      damageLog: log,
      stockAdjustment,
      auditSummary: `RMA Resolution (${params.outcome}) for ${log.logNumber}: ${log.productName}`,
      staffName: params.resolvedBy,
    })
    .catch(err => console.warn('[DamageManager] Atomic RMA resolution cloud sync error:', err));

  AuditLogger.log({
    actionType: 'DAMAGE_RESOLVED',
    category: 'inventory',
    severity: params.outcome === 'warranty_rejected' ? 'warning' : 'success',
    summary: `RMA Resolution (${params.outcome}) for ${log.logNumber}: ${log.productName}`,
    details: {
      targetId: log.productId,
      targetName: log.productName,
      invoiceNumber: log.logNumber,
      amount: log.rmaCreditAmount ?? log.costImpact,
      locationId: locId,
      notes: log.rmaResolutionNotes,
    },
  });

  return { success: true, updatedLog: log, updatedProduct };
}

/**
 * Resolution 2: Write-Off (Scrap)
 * Permanently removes item from physical inventory counts and logs a financial loss record.
 */
export function executeDispositionWriteOff(params: DispositionWriteOffParams): {
  success: boolean;
  updatedLog?: DamageLog;
  updatedProduct?: Product;
  expenseRecord?: ExpenseRecord;
  error?: string;
} {
  const logs = StorageService.getDamageLogs();
  const logIndex = logs.findIndex(l => l.id === params.logId);
  if (logIndex === -1) return { success: false, error: 'Damage log not found.' };

  const log = { ...logs[logIndex] };

  // Strict Double-Disposition Guard: prevent duplicate financial loss expenses & double stock decrement
  if (TERMINAL_LOG_STATUSES.has(log.status)) {
    return {
      success: false,
      error: `Cannot Write-Off: Log #${log.logNumber} is already closed ("${log.status}"). Duplicate write-offs are blocked.`,
    };
  }

  const qty = Math.max(1, Number(log.quarantinedQuantity) || 1);
  const locId = log.locationId || StorageService.getActiveLocationId();
  const products = StorageService.getProducts();
  const prodIndex = products.findIndex(p => p.id === log.productId);

  // 1. Create a Financial Loss Record in Expense Ledger
  const voucherNumber = `EXP-SCRAP-${Date.now().toString().slice(-6)}`;
  const financialLossExpense: ExpenseRecord = {
    id: `exp-scrap-${Date.now()}`,
    voucherNumber,
    date: toMmtDateString(),
    title: `Damaged Stock Write-Off (Scrap): ${log.productName} [${log.logNumber}]`,
    category: 'damage_loss',
    amount: log.costImpact,
    paymentMethod: 'cash',
    fundingSource: 'revenue_cash',
    paidTo: 'Inventory Scrap Write-Off',
    recordedBy: params.authorizedBy || 'Store Manager',
    paymentRef: log.logNumber,
    deductFromCashDrawer: false,
    locationId: locId,
    notes: `Scrap write-off loss for ${qty} unit(s) of ${log.productName}. Serial/IMEI: ${log.serialOrImei || 'N/A'}. Reason: ${params.scrapReason || log.damageReason || 'Unrepairable damage'}`,
    isAutoGenerated: true,
    isInventoryAssetLoss: true,
  };

  StorageService.saveExpense(financialLossExpense, false);

  // 2. Permanently remove the quarantined quantity from product counts
  let updatedProduct: Product | undefined;
  if (prodIndex !== -1) {
    const prod = { ...products[prodIndex] };
    prod.quarantinedStock = Math.max(0, (prod.quarantinedStock || qty) - qty);

    if (log.serialOrImei) {
      if (prod.imeiList) {
        prod.imeiList = prod.imeiList.filter(im => im !== log.serialOrImei && (!log.imei2 || im !== log.imei2));
      }
      if (prod.imeiPairs) {
        prod.imeiPairs = prod.imeiPairs.filter(
          p => p.imei1 !== log.serialOrImei && p.imei2 !== log.serialOrImei
        );
      }
      if (prod.quarantinedImeis) {
        prod.quarantinedImeis = prod.quarantinedImeis.filter(
          im => im !== log.serialOrImei && (!log.imei2 || im !== log.imei2)
        );
      }
    }

    prod.itemStatus = prod.stock > 0 ? 'Available' : 'Written-Off';
    StorageService.saveProduct(prod, params.authorizedBy, false);
    updatedProduct = prod;
  }

  // 3. Update DamageLog
  log.status = 'Written-Off';
  log.phase = 'disposed';
  log.dispositionAction = 'write_off';
  log.dispositionDate = new Date().toISOString();
  log.dispositionBy = params.authorizedBy || 'Store Manager';
  log.scrapReason = params.scrapReason || 'Unrepairable damage / scrap disposal';
  log.lossRecordedAmount = log.costImpact;
  log.expenseVoucherNumber = voucherNumber;
  log.expenseId = financialLossExpense.id;

  logs[logIndex] = log;
  StorageService.saveDamageLogs(logs, false);

  const deviceUnitUpdates = [log.serialOrImei, log.imei2]
    .filter(Boolean)
    .map(im => ({
      imei: String(im),
      productId: log.productId,
      productName: log.productName,
      locationId: locId,
      status: 'written_off' as const,
    }));

  firestoreSync
    .executeAtomicDamageMutation({
      product: updatedProduct,
      deviceUnitUpdates,
      damageLog: log,
      expenseRecord: financialLossExpense,
      auditSummary: `Written-Off ${qty} unit(s) of ${log.productName} (${log.logNumber}) — Loss: ${log.costImpact.toLocaleString()} Ks`,
      staffName: params.authorizedBy,
    })
    .catch(err => console.warn('[DamageManager] Atomic write-off cloud sync error:', err));

  AuditLogger.log({
    actionType: 'DAMAGE_RESOLVED',
    category: 'inventory',
    severity: 'danger',
    summary: `Written-Off ${qty} unit(s) of ${log.productName} (${log.logNumber}) — Loss: ${log.costImpact.toLocaleString()} Ks`,
    details: {
      targetId: log.productId,
      targetName: log.productName,
      invoiceNumber: log.logNumber,
      quantityChange: -qty,
      amount: log.costImpact,
      locationId: locId,
      reason: log.scrapReason,
    },
  });

  return {
    success: true,
    updatedLog: log,
    updatedProduct,
    expenseRecord: financialLossExpense,
  };
}

/**
 * Resolution 3: Move to B-Stock
 * Reclaims quarantined unit(s) at a discounted price.
 * Odoo Catalog Protection: If the original catalog product has other active brand-new units,
 * automatically splits off a dedicated B-Stock SKU product so remaining brand-new stock
 * keeps its original selling price and condition untouched!
 */
export function executeDispositionBStock(params: DispositionBStockParams): {
  success: boolean;
  updatedLog?: DamageLog;
  updatedProduct?: Product;
  bStockProduct?: Product;
  error?: string;
} {
  const logs = StorageService.getDamageLogs();
  const logIndex = logs.findIndex(l => l.id === params.logId);
  if (logIndex === -1) return { success: false, error: 'Damage log not found.' };

  const log = { ...logs[logIndex] };

  // Strict Double-Disposition Guard: prevent duplicate B-Stock stock inflation
  if (TERMINAL_LOG_STATUSES.has(log.status)) {
    return {
      success: false,
      error: `Cannot move to B-Stock: Log #${log.logNumber} is already closed ("${log.status}").`,
    };
  }

  if (typeof params.newDiscountedPrice !== 'number' || params.newDiscountedPrice <= 0) {
    return { success: false, error: 'A valid discounted selling price greater than 0 is required.' };
  }

  const qty = Math.max(1, Number(log.quarantinedQuantity) || 1);
  const locId = log.locationId || StorageService.getActiveLocationId();
  const nowIso = new Date().toISOString();
  const products = StorageService.getProducts();
  const prodIndex = products.findIndex(p => p.id === log.productId);

  let updatedProduct: Product | undefined;
  let bStockProduct: Product | undefined;
  let stockAdjustment: StockAdjustment | undefined;
  const branchDeltas: Array<{ productId: string; locationId: string; delta: number; fallbackStock?: number }> = [];
  const deviceUnitUpdates: Array<{
    imei: string;
    productId: string;
    productName: string;
    locationId: string;
    status: 'in_stock';
  }> = [];

  if (prodIndex !== -1) {
    const origProd = { ...products[prodIndex] };
    const unitCost = qty > 0 ? Math.round((log.costImpact || 0) / qty) : origProd.costPrice;

    // Check if the shared catalog product has other active brand-new units that must NOT be discounted
    const hasOtherActiveStock = origProd.stock > 0;
    const shouldSplitIntoBStockSku = hasOtherActiveStock && !origProd.isBStock;

    if (shouldSplitIntoBStockSku) {
      // 1A. Deduct quarantined unit & remove its IMEI from the original brand-new product (price/condition untouched!)
      origProd.quarantinedStock = Math.max(0, (origProd.quarantinedStock || qty) - qty);
      let movedPair: ImeiPair | undefined;
      if (log.serialOrImei) {
        if (origProd.imeiPairs) {
          movedPair = origProd.imeiPairs.find(
            p => p.imei1 === log.serialOrImei || p.imei2 === log.serialOrImei
          );
          origProd.imeiPairs = origProd.imeiPairs.filter(
            p => p.imei1 !== log.serialOrImei && p.imei2 !== log.serialOrImei
          );
        }
        if (origProd.quarantinedImeis) {
          origProd.quarantinedImeis = origProd.quarantinedImeis.filter(
            im => im !== log.serialOrImei && (!log.imei2 || im !== log.imei2)
          );
        }
        if (origProd.imeiList) {
          origProd.imeiList = origProd.imeiList.filter(im => im !== log.serialOrImei);
        }
      }

      // 1B. Create a dedicated B-Stock SKU product for ONLY this quarantined unit/qty
      const bStockId = `bstock-${origProd.id}-${Date.now().toString(36)}`;
      const shortTag = log.logNumber.replace(/^DMG-/, '');
      const newBStockPairs: ImeiPair[] = log.serialOrImei
        ? [
            {
              imei1: log.serialOrImei,
              ...(log.imei2 || movedPair?.imei2 ? { imei2: log.imei2 || movedPair?.imei2 } : {}),
              status: 'Available',
              locationId: locId,
              costPrice: movedPair?.costPrice || unitCost || origProd.costPrice,
              sellingPrice: params.newDiscountedPrice,
              receivedDate: nowIso,
            },
          ]
        : [];

      bStockProduct = {
        ...origProd,
        id: bStockId,
        name: origProd.name.startsWith('[B-Stock]') ? origProd.name : `[B-Stock] ${origProd.name}`,
        sku: `${origProd.sku || 'SKU'}-BS-${shortTag}`,
        barcode: `${origProd.barcode || origProd.sku || bStockId}-BS`,
        stock: qty,
        quarantinedStock: 0,
        quarantinedImeis: [],
        costPrice: unitCost || origProd.costPrice,
        sellingPrice: params.newDiscountedPrice,
        isBStock: true,
        bStockDiscountedPrice: params.newDiscountedPrice,
        condition: 'used_grade_a',
        itemStatus: 'Available',
        imeiList: log.serialOrImei ? [log.serialOrImei] : [],
        imeiPairs: newBStockPairs,
        description: [
          params.bStockCondition || 'Open-Box/Refurbished',
          params.bStockNotes,
          `Source Damage Log: ${log.logNumber}`,
        ]
          .filter(Boolean)
          .join(' • '),
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      StorageService.saveProduct(origProd, params.resolvedBy, false);
      StorageService.saveProduct(bStockProduct, params.resolvedBy, false);
      try {
        StorageService.updateBranchStock(bStockProduct.id, locId, qty, 0, false);
      } catch (e) {
        console.warn('Failed to initialize branch stock for split B-Stock SKU:', e);
      }

      branchDeltas.push({ productId: bStockProduct.id, locationId: locId, delta: qty, fallbackStock: 0 });
      if (log.serialOrImei) {
        deviceUnitUpdates.push({
          imei: log.serialOrImei,
          productId: bStockProduct.id,
          productName: bStockProduct.name,
          locationId: locId,
          status: 'in_stock',
        });
      }

      log.bStockProductId = bStockProduct.id;
      updatedProduct = origProd;

      stockAdjustment = {
        id: `adj-bstk-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        productId: bStockProduct.id,
        productName: bStockProduct.name,
        type: 'add',
        quantityChange: qty,
        previousStock: 0,
        newStock: qty,
        reason: 'restock',
        reasonNotes: `Split ${qty} quarantined unit(s) into dedicated B-Stock SKU (${bStockProduct.sku}) at ${params.newDiscountedPrice}. Brand-new catalog product price preserved. Log: ${log.logNumber}`,
        timestamp: nowIso,
        adjustedBy: params.resolvedBy || 'Store Manager',
        imeiList: log.serialOrImei ? [log.serialOrImei] : undefined,
      };
    } else {
      // Solo unit (stock === 0) or already a B-Stock SKU: restore in-place
      const prevStock = origProd.stock;
      origProd.stock = prevStock + qty;
      origProd.quarantinedStock = Math.max(0, (origProd.quarantinedStock || qty) - qty);
      origProd.isBStock = true;
      origProd.bStockDiscountedPrice = params.newDiscountedPrice;
      origProd.sellingPrice = params.newDiscountedPrice;
      origProd.condition = 'used_grade_a';
      origProd.itemStatus = 'Available';

      if (log.serialOrImei) {
        origProd.imeiPairs = origProd.imeiPairs || [];
        const pairIdx = origProd.imeiPairs.findIndex(
          p => p.imei1 === log.serialOrImei || p.imei2 === log.serialOrImei
        );
        if (pairIdx !== -1) {
          const updatedPairs = [...origProd.imeiPairs];
          updatedPairs[pairIdx] = {
            ...updatedPairs[pairIdx],
            status: 'Available',
            locationId: locId,
            sellingPrice: params.newDiscountedPrice,
          };
          origProd.imeiPairs = updatedPairs;
        } else {
          origProd.imeiPairs.push({
            imei1: log.serialOrImei,
            ...(log.imei2 ? { imei2: log.imei2 } : {}),
            status: 'Available',
            locationId: locId,
            costPrice: unitCost || origProd.costPrice,
            sellingPrice: params.newDiscountedPrice,
            receivedDate: nowIso,
          });
        }
        if (origProd.quarantinedImeis) {
          origProd.quarantinedImeis = origProd.quarantinedImeis.filter(
            im => im !== log.serialOrImei && (!log.imei2 || im !== log.imei2)
          );
        }
        if (!origProd.imeiList) origProd.imeiList = [];
        if (!origProd.imeiList.includes(log.serialOrImei)) {
          origProd.imeiList.push(log.serialOrImei);
        }
        deviceUnitUpdates.push({
          imei: log.serialOrImei,
          productId: origProd.id,
          productName: origProd.name,
          locationId: locId,
          status: 'in_stock',
        });
      }

      StorageService.saveProduct(origProd, params.resolvedBy, false);
      try {
        StorageService.updateBranchStock(origProd.id, locId, qty, 0, false);
      } catch (e) {
        console.warn('Failed to update branch stock during B-stock restock:', e);
      }

      branchDeltas.push({ productId: origProd.id, locationId: locId, delta: qty, fallbackStock: prevStock });
      log.bStockProductId = origProd.id;
      updatedProduct = origProd;

      stockAdjustment = {
        id: `adj-bstk-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        productId: origProd.id,
        productName: origProd.name,
        type: 'add',
        quantityChange: qty,
        previousStock: prevStock,
        newStock: origProd.stock,
        reason: 'restock',
        reasonNotes: `Reinstated ${qty} unit(s) as Open-Box B-Stock at discounted price ${params.newDiscountedPrice}. Log: ${log.logNumber}`,
        timestamp: nowIso,
        adjustedBy: params.resolvedBy || 'Store Manager',
        imeiList: log.serialOrImei ? [log.serialOrImei] : undefined,
      };
    }

    if (stockAdjustment) {
      StorageService.recordStockAdjustment(stockAdjustment);
    }
  }

  // 2. Update DamageLog
  log.status = 'Available';
  log.phase = 'disposed';
  log.dispositionAction = 'b_stock';
  log.dispositionDate = nowIso;
  log.dispositionBy = params.resolvedBy || 'Store Manager';
  log.bStockDiscountedPrice = params.newDiscountedPrice;
  log.bStockCondition = params.bStockCondition || 'Open-Box/Refurbished';
  log.bStockNotes = params.bStockNotes || '';

  logs[logIndex] = log;
  StorageService.saveDamageLogs(logs, false);

  firestoreSync
    .executeAtomicDamageMutation({
      product: updatedProduct,
      bStockProduct,
      branchDeltas,
      deviceUnitUpdates,
      damageLog: log,
      stockAdjustment,
      auditSummary: `Moved ${qty} unit(s) of ${log.productName} (${log.logNumber}) to B-Stock @ ${params.newDiscountedPrice.toLocaleString()} Ks${bStockProduct ? ` [New SKU: ${bStockProduct.sku}]` : ''}`,
      staffName: params.resolvedBy,
    })
    .catch(err => console.warn('[DamageManager] Atomic B-Stock cloud sync error:', err));

  AuditLogger.log({
    actionType: 'DAMAGE_RESOLVED',
    category: 'inventory',
    severity: 'success',
    summary: `Disposition B-Stock: ${qty} unit(s) of ${log.productName} (${log.logNumber}) reinstated at ${params.newDiscountedPrice.toLocaleString()} Ks${bStockProduct ? ` [New SKU: ${bStockProduct.sku}]` : ''}`,
    details: {
      targetId: log.productId,
      targetName: log.productName,
      invoiceNumber: log.logNumber,
      quantityChange: qty,
      amount: params.newDiscountedPrice,
      locationId: locId,
    },
  });

  return { success: true, updatedLog: log, updatedProduct, bStockProduct };
}

/**
 * Validation check for POS Register checkout:
 * Ensures quarantined, pending RMA, or written-off items cannot be sold.
 */
export function isItemSellable(
  product: Product,
  specificImei?: string
): { sellable: boolean; reason?: string } {
  if (product.itemStatus === 'Quarantined') {
    return { sellable: false, reason: `"${product.name}" is currently Quarantined due to damage.` };
  }

  if (product.itemStatus === 'Pending RMA') {
    return { sellable: false, reason: `"${product.name}" is marked as Pending RMA (Vendor Return).` };
  }

  if (product.itemStatus === 'Written-Off') {
    return { sellable: false, reason: `"${product.name}" has been Written-Off (Scrapped).` };
  }

  if (product.stock <= 0) {
    return { sellable: false, reason: `"${product.name}" has 0 units available in stock.` };
  }

  if (specificImei) {
    const clean = specificImei.trim();
    if (product.quarantinedImeis?.includes(clean)) {
      return {
        sellable: false,
        reason: `IMEI ${clean} is currently Quarantined due to reported damage. Cannot check out at POS.`,
      };
    }
    const pair = product.imeiPairs?.find(p => p.imei1 === clean || p.imei2 === clean);
    if (pair && pair.status && NON_SELLABLE_PAIR_STATUSES.has(pair.status)) {
      return {
        sellable: false,
        reason: `IMEI ${clean} is marked as "${pair.status}". Cannot check out at POS.`,
      };
    }
  }

  return { sellable: true };
}

/**
 * Helper to search items for Quarantine Selection (by Barcode, Serial/IMEI, SKU, or Name)
 */
export function searchItemsForQuarantine(
  query: string,
  products: Product[]
): Array<{
  product: Product;
  matchedField: 'barcode' | 'imei' | 'sku' | 'name';
  matchedValue: string;
  matchedImeiPair?: ImeiPair;
}> {
  const clean = query.trim().toLowerCase();
  if (!clean) return [];

  const results: Array<{
    product: Product;
    matchedField: 'barcode' | 'imei' | 'sku' | 'name';
    matchedValue: string;
    matchedImeiPair?: ImeiPair;
  }> = [];

  for (const p of products) {
    if (p.barcode && p.barcode.toLowerCase() === clean) {
      results.push({ product: p, matchedField: 'barcode', matchedValue: p.barcode });
      continue;
    }

    if (p.imeiPairs && p.imeiPairs.length > 0) {
      const pair = p.imeiPairs.find(
        pr => pr.imei1.toLowerCase() === clean || (pr.imei2 && pr.imei2.toLowerCase() === clean)
      );
      if (pair) {
        results.push({
          product: p,
          matchedField: 'imei',
          matchedValue: pair.imei1.toLowerCase() === clean ? pair.imei1 : pair.imei2!,
          matchedImeiPair: pair,
        });
        continue;
      }
    }

    if (p.imeiList && p.imeiList.some(im => im.toLowerCase() === clean)) {
      const im = p.imeiList.find(i => i.toLowerCase() === clean)!;
      results.push({ product: p, matchedField: 'imei', matchedValue: im });
      continue;
    }

    if (p.sku && p.sku.toLowerCase() === clean) {
      results.push({ product: p, matchedField: 'sku', matchedValue: p.sku });
      continue;
    }

    if (p.name.toLowerCase().includes(clean) || p.model.toLowerCase().includes(clean)) {
      results.push({ product: p, matchedField: 'name', matchedValue: p.name });
    }
  }

  return results;
}

// =========================================================================
// CUSTOMER ERROR ITEM RETURN & EXCHANGE / VENDOR RMA INTAKE
// =========================================================================
export interface CustomerReturnParams {
  customerId?: string;
  customerName: string;
  customerPhone?: string;
  originalInvoiceNumber: string;
  saleId?: string;
  originalUnitCost?: number;
  productId: string;
  productName: string;
  defectiveSerialOrImei?: string;
  defectiveImei2?: string;
  defectReason: DamageReason;
  defectNotes: string;
  actionType: 'replace_from_stock' | 'return_to_vendor';
  replacementImei?: string;
  vendorName?: string;
  processedBy: string;
  photoProof?: string;
}

export function processCustomerDefectiveReturn(params: CustomerReturnParams): {
  success: boolean;
  log?: DamageLog;
  updatedProduct?: Product;
  error?: string;
} {
  const products = StorageService.getProducts();
  const productIndex = products.findIndex(p => p.id === params.productId);

  if (productIndex === -1) {
    return { success: false, error: 'Product not found in store inventory database.' };
  }

  const cleanDefectiveImei = params.defectiveSerialOrImei ? params.defectiveSerialOrImei.trim() : '';
  const cleanReplacementImei = params.replacementImei ? params.replacementImei.trim() : '';

  // Guard 1: Check original sale status (block already refunded/voided invoices or refunded IMEIs)
  const sales = StorageService.getSales();
  const origSale = sales.find(
    s =>
      (params.saleId && s.id === params.saleId) ||
      (params.originalInvoiceNumber && s.invoiceNumber === params.originalInvoiceNumber)
  );
  if (origSale) {
    if (origSale.status === 'refunded' || origSale.status === 'voided') {
      return {
        success: false,
        error: `Cannot process defective exchange: Invoice #${origSale.invoiceNumber} is already "${origSale.status}".`,
      };
    }
    if (cleanDefectiveImei) {
      const refundedItem = (origSale.items || []).find(
        it =>
          it.productId === params.productId &&
          (it.refundedImeis || []).includes(cleanDefectiveImei)
      );
      if (refundedItem) {
        return {
          success: false,
          error: `IMEI "${cleanDefectiveImei}" has already been refunded on Invoice #${origSale.invoiceNumber}.`,
        };
      }
    }
  }

  // Guard 2: Duplicate Defective Return Guard against existing damageLogs
  if (cleanDefectiveImei) {
    const existingLogs = StorageService.getDamageLogs();
    const dupLog = existingLogs.find(
      l =>
        l.serialOrImei === cleanDefectiveImei &&
        l.originalInvoiceNumber === params.originalInvoiceNumber &&
        l.isCustomerReturn
    );
    if (dupLog) {
      return {
        success: false,
        error: `Duplicate return blocked: IMEI "${cleanDefectiveImei}" from Invoice #${params.originalInvoiceNumber} was already processed under Log #${dupLog.logNumber} (${dupLog.status}).`,
      };
    }
  }

  const product = { ...products[productIndex] };
  const activeLocId = StorageService.getActiveLocationId();
  const activeLocName = StorageService.getLocations().find(l => l.id === activeLocId)?.name;
  const branchInfo = getBranchSellableInfo(product, activeLocId);
  const previousStock = product.stock;
  const previousQuarantined = product.quarantinedStock || 0;
  const nowIso = new Date().toISOString();

  let matchedReplacementPair: ImeiPair | undefined;
  const branchDeltas: Array<{ productId: string; locationId: string; delta: number; fallbackStock?: number }> = [];
  const deviceUnitUpdates: Array<{
    imei: string;
    productId: string;
    productName: string;
    locationId: string;
    status: 'in_stock' | 'quarantined' | 'pending_rma' | 'written_off' | 'sold';
    soldInvoiceId?: string | null;
  }> = [];

  if (params.actionType === 'replace_from_stock') {
    // Branch-scoped sellable stock check
    if (branchInfo.sellableStock <= 0) {
      return {
        success: false,
        error: `Cannot replace from stock: "${product.name}" has 0 sellable units available in this branch. Please select Option 2 (Return to Vendor).`,
      };
    }

    // Validate serialized replacement IMEI belongs to this branch and is sellable
    if (cleanReplacementImei) {
      if ((product.quarantinedImeis || []).includes(cleanReplacementImei)) {
        return {
          success: false,
          error: `Replacement IMEI "${cleanReplacementImei}" is currently Quarantined and cannot be issued.`,
        };
      }
      if (product.imeiPairs && product.imeiPairs.length > 0) {
        const repPair = product.imeiPairs.find(
          p => p.imei1 === cleanReplacementImei || p.imei2 === cleanReplacementImei
        );
        if (!repPair) {
          return {
            success: false,
            error: `Replacement IMEI "${cleanReplacementImei}" was not found in active stock.`,
          };
        }
        if (repPair.status && NON_SELLABLE_PAIR_STATUSES.has(repPair.status)) {
          return {
            success: false,
            error: `Replacement IMEI "${cleanReplacementImei}" is not sellable (status: "${repPair.status}").`,
          };
        }
        if (repPair.locationId && repPair.locationId !== activeLocId) {
          return {
            success: false,
            error: `Replacement IMEI "${cleanReplacementImei}" belongs to another branch.`,
          };
        }
        matchedReplacementPair = repPair;
      }

      if (product.imeiList) {
        product.imeiList = product.imeiList.filter(
          im => im !== cleanReplacementImei && (!matchedReplacementPair?.imei2 || im !== matchedReplacementPair.imei2)
        );
      }
      if (product.imeiPairs && product.imeiPairs.length > 0) {
        product.imeiPairs = product.imeiPairs.filter(
          p => p.imei1 !== cleanReplacementImei && p.imei2 !== cleanReplacementImei
        );
      }

      deviceUnitUpdates.push({
        imei: cleanReplacementImei,
        productId: product.id,
        productName: product.name,
        locationId: activeLocId,
        status: 'sold',
        soldInvoiceId: origSale?.id || params.originalInvoiceNumber,
      });
    } else if (branchInfo.sellablePairs.length > 0) {
      return {
        success: false,
        error: `Please select a specific replacement IMEI for serialized product "${product.name}".`,
      };
    }

    product.stock = Math.max(0, product.stock - 1);
    product.quarantinedStock = previousQuarantined + 1;

    if (cleanDefectiveImei) {
      const currentQuarantinedImeis = new Set(product.quarantinedImeis || []);
      currentQuarantinedImeis.add(cleanDefectiveImei);
      if (params.defectiveImei2) {
        currentQuarantinedImeis.add(params.defectiveImei2.trim());
      }
      product.quarantinedImeis = Array.from(currentQuarantinedImeis);

      if (product.imeiPairs) {
        const defIdx = product.imeiPairs.findIndex(
          p => p.imei1 === cleanDefectiveImei || p.imei2 === cleanDefectiveImei
        );
        if (defIdx !== -1) {
          const updatedPairs = [...product.imeiPairs];
          updatedPairs[defIdx] = { ...updatedPairs[defIdx], status: 'Quarantined' };
          product.imeiPairs = updatedPairs;
        }
      }

      deviceUnitUpdates.push({
        imei: cleanDefectiveImei,
        productId: product.id,
        productName: product.name,
        locationId: activeLocId,
        status: 'quarantined',
      });
    }

    try {
      StorageService.updateBranchStock(product.id, activeLocId, -1, 0, false);
    } catch (e) {
      console.warn('Failed to update local branch stock for replacement unit:', e);
    }
    branchDeltas.push({ productId: product.id, locationId: activeLocId, delta: -1, fallbackStock: previousStock });
  } else {
    // 'return_to_vendor': Defective unit enters Pending RMA directly
    product.quarantinedStock = previousQuarantined + 1;

    if (cleanDefectiveImei) {
      const currentQuarantinedImeis = new Set(product.quarantinedImeis || []);
      currentQuarantinedImeis.add(cleanDefectiveImei);
      if (params.defectiveImei2) {
        currentQuarantinedImeis.add(params.defectiveImei2.trim());
      }
      product.quarantinedImeis = Array.from(currentQuarantinedImeis);

      deviceUnitUpdates.push({
        imei: cleanDefectiveImei,
        productId: product.id,
        productName: product.name,
        locationId: activeLocId,
        status: 'pending_rma',
      });
    }
  }

  // Hybrid Costing: prefer original sale unit cost -> replacement IMEI cost -> product costPrice
  const resolvedUnitCost =
    params.originalUnitCost && params.originalUnitCost > 0
      ? Math.round(params.originalUnitCost)
      : matchedReplacementPair?.costPrice && matchedReplacementPair.costPrice > 0
        ? Math.round(matchedReplacementPair.costPrice)
        : product.costPrice;

  const isVendorRma = params.actionType === 'return_to_vendor';
  const newLog: DamageLog = {
    id: `dmg-ret-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    logNumber: generateDamageLogNumber(),
    productId: product.id,
    productName: product.name,
    brand: product.brand,
    category: product.category,
    subCategory: product.subCategory,
    sku: product.sku,
    barcode: product.barcode,
    serialOrImei: cleanDefectiveImei || undefined,
    imei2: params.defectiveImei2,
    costImpact: resolvedUnitCost,
    originalSellingPrice: product.sellingPrice,
    quarantinedQuantity: 1,
    locationId: activeLocId,
    locationName: activeLocName,
    status: isVendorRma ? 'Pending RMA' : 'Quarantined',
    phase: isVendorRma ? 'disposed' : 'quarantine',
    dispositionAction: isVendorRma ? 'rma' : undefined,
    dispositionDate: isVendorRma ? nowIso : undefined,
    dispositionBy: isVendorRma ? (params.processedBy || 'Staff Member') : undefined,
    damageReason: params.defectReason || 'Customer return defect',
    reportedAt: nowIso,
    reportedBy: params.processedBy || 'Staff Member',
    quarantineNotes: isVendorRma
      ? `Customer Defective Return (Vendor RMA Intake): No sellable stock for exchange or customer opted for Vendor RMA. Defect: ${params.defectNotes}`
      : `Customer Defective Return (Stock Exchange): Replaced with unit from stock${cleanReplacementImei ? ` (SN/IMEI: ${cleanReplacementImei})` : ''}. Defective unit isolated. Defect: ${params.defectNotes}`,
    photoProof: params.photoProof,
    rmaVendorName: isVendorRma ? (params.vendorName || product.supplierName || 'Default Vendor') : undefined,
    isCustomerReturn: true,
    customerId: params.customerId,
    customerName: params.customerName,
    customerPhone: params.customerPhone,
    originalInvoiceNumber: params.originalInvoiceNumber,
    returnExchangeType: params.actionType,
    replacementSerialOrImei: cleanReplacementImei || undefined,
  };

  const stockAdjustment: StockAdjustment = {
    id: `adj-ret-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    productId: product.id,
    productName: product.name,
    type: params.actionType === 'replace_from_stock' ? 'reduce' : 'set_exact',
    quantityChange: params.actionType === 'replace_from_stock' ? -1 : 0,
    previousStock,
    newStock: product.stock,
    reason: 'damaged',
    reasonNotes: isVendorRma
      ? `Customer return for ${product.name} received into Quarantine / Pending Vendor RMA. Customer: ${params.customerName} (Inv: ${params.originalInvoiceNumber}). Log: ${newLog.logNumber}`
      : `Customer exchange for ${product.name}: Issued replacement unit${cleanReplacementImei ? ` (SN: ${cleanReplacementImei})` : ''}. Quarantined defective unit ${cleanDefectiveImei || ''}. Log: ${newLog.logNumber}`,
    timestamp: nowIso,
    adjustedBy: params.processedBy || 'Staff Member',
    imeiList: cleanDefectiveImei ? [cleanDefectiveImei] : undefined,
  };

  StorageService.saveProduct(product, params.processedBy, false);
  StorageService.addDamageLog(newLog);
  StorageService.recordStockAdjustment(stockAdjustment);

  firestoreSync
    .executeAtomicDamageMutation({
      product,
      branchDeltas,
      deviceUnitUpdates,
      damageLog: newLog,
      stockAdjustment,
      auditSummary: isVendorRma
        ? `Customer Defective Return → Vendor RMA (${newLog.logNumber}) for ${product.name} [Inv #${params.originalInvoiceNumber}]`
        : `Customer Defective Exchange (${newLog.logNumber}) for ${product.name} [Replaced with ${cleanReplacementImei || '1 unit'}, Defective ${cleanDefectiveImei || 'unit'} Quarantined]`,
      staffName: params.processedBy,
    })
    .catch(err => console.warn('[DamageManager] Atomic customer return cloud sync error:', err));

  return {
    success: true,
    log: newLog,
    updatedProduct: product,
  };
}
