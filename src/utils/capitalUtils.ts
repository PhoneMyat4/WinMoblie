import { Product, CashDrawerRecord, CreditSaleRecord, ExpenseRecord, Sale, MonthlyCapitalSnapshot, RunningCapitalBreakdown, PurchaseRecord } from '../types';
import { StorageService } from './storage';

/**
 * Calculates true live running capital based on:
 * 1. Remaining Inventory Valuation (at cost price)
 * 2. Total Remaining Cash:
 *    - Live Cash Drawer Expected Balance (physical counter register)
 *    - Digital Cash Pool & Bank Reserves (KPay, Wave, Bank accounts net of digital expenses and supplier PO payments)
 * 3. Accounts Receivable (Outstanding Customer Credit Sales balance)
 * 4. Quarantined / Damaged stock valuation (tracked separately to prevent double-deductions)
 */
const NON_SELLABLE_VALUATION_STATUSES = new Set([
  'Sold',
  'Quarantined',
  'Pending RMA',
  'Written-Off',
  'RMA Resolved',
  'RMA',
  'Defective',
]);

/**
 * Computes exact cost valuation for a product's in-stock sellable units.
 * For serialized phones with `imeiPairs`, sums each active in-stock IMEI's own `costPrice`
 * (Specific Identification Costing) so selling or adding individual IMEIs at different batch prices
 * always reflects the true remaining cost of the specific units on the shelf.
 */
export function getProductTotalStockCostValuation(p: Product): number {
  const sellable = Math.max(0, Number(p.stock) || 0);
  if (sellable <= 0) return 0;
  const fallbackUnitCost = Math.max(0, Number(p.costPrice) || 0);

  if (Array.isArray(p.imeiPairs) && p.imeiPairs.length > 0) {
    const quarantinedSet = new Set(
      (p.quarantinedImeis || []).map(im => String(im).trim()).filter(Boolean)
    );
    const activePairs = p.imeiPairs.filter(pair => {
      const im1 = String(pair?.imei1 || '').trim();
      const im2 = String(pair?.imei2 || '').trim();
      if (!im1) return false;
      if (quarantinedSet.has(im1) || (im2 && quarantinedSet.has(im2))) return false;
      if (pair.status && NON_SELLABLE_VALUATION_STATUSES.has(pair.status)) return false;
      return true;
    });

    if (activePairs.length > 0) {
      const pairsToValue = activePairs.slice(0, sellable);
      const pairsCostSum = pairsToValue.reduce((sum, pair) => {
        const pairCost =
          pair.costPrice !== undefined &&
          pair.costPrice !== null &&
          Number.isFinite(Number(pair.costPrice)) &&
          Number(pair.costPrice) >= 0
            ? Number(pair.costPrice)
            : fallbackUnitCost;
        return sum + pairCost;
      }, 0);
      const unpairedQty = Math.max(0, sellable - pairsToValue.length);
      return Math.round(pairsCostSum + unpairedQty * fallbackUnitCost);
    }
  }

  return Math.round(sellable * fallbackUnitCost);
}

/**
 * Computes exact cost valuation for a product's quarantined/RMA units using per-IMEI costPrice when available.
 */
export function getProductQuarantinedCostValuation(p: Product): number {
  const quarantined = Math.max(0, Number(p.quarantinedStock) || 0);
  if (quarantined <= 0) return 0;
  const fallbackUnitCost = Math.max(0, Number(p.costPrice) || 0);

  if (Array.isArray(p.imeiPairs) && p.imeiPairs.length > 0) {
    const quarantinedSet = new Set(
      (p.quarantinedImeis || []).map(im => String(im).trim()).filter(Boolean)
    );
    const quarantinedPairs = p.imeiPairs.filter(pair => {
      const im1 = String(pair?.imei1 || '').trim();
      const im2 = String(pair?.imei2 || '').trim();
      if (!im1) return false;
      return (
        quarantinedSet.has(im1) ||
        (Boolean(im2) && quarantinedSet.has(im2)) ||
        pair.status === 'Quarantined' ||
        pair.status === 'Pending RMA'
      );
    });

    if (quarantinedPairs.length > 0) {
      const pairsToValue = quarantinedPairs.slice(0, quarantined);
      const pairsCostSum = pairsToValue.reduce((sum, pair) => {
        const pairCost =
          pair.costPrice !== undefined &&
          pair.costPrice !== null &&
          Number.isFinite(Number(pair.costPrice)) &&
          Number(pair.costPrice) >= 0
            ? Number(pair.costPrice)
            : fallbackUnitCost;
        return sum + pairCost;
      }, 0);
      const unpairedQty = Math.max(0, quarantined - pairsToValue.length);
      return Math.round(pairsCostSum + unpairedQty * fallbackUnitCost);
    }
  }

  return Math.round(quarantined * fallbackUnitCost);
}

export function calculateRunningCapital(
  products: Product[],
  cashDrawer: CashDrawerRecord,
  creditSales: CreditSaleRecord[],
  expenses: ExpenseRecord[],
  sales: Sale[] = [],
  monthFilterYM?: string,
  purchases?: PurchaseRecord[]
): RunningCapitalBreakdown {
  // 1. Remaining Sellable Inventory Valuation at cost (Per-IMEI specific cost for phones, unit cost for accessories)
  const remainingStockValuation = products.reduce((acc, p) => {
    return acc + getProductTotalStockCostValuation(p);
  }, 0);

  // 2. Quarantined Damaged Stock Valuation
  const quarantinedStockValuation = products.reduce((acc, p) => {
    return acc + getProductQuarantinedCostValuation(p);
  }, 0);

  // 3. Cash in Drawer (Live Counter Cash)
  const cashInDrawer = Math.max(0, cashDrawer?.expectedInDrawer || 0);

  // 4. Digital Cash Pool & Bank Accounts Balance from Sales, Credit Repayments, Pre-Order Deposits, Expenses, Purchases, Transfers & Refunds
  // Inflows: Digital sales revenue (KPay, Wave, Banks, Split digital portion, Credit down payments & repayments, and Pre-Order digital deposits)
  let digitalSalesRevenue = 0;
  const targetSales = monthFilterYM 
    ? sales.filter(s => s.date?.startsWith(monthFilterYM))
    : sales;

  targetSales.forEach(s => {
    if (s.status === 'voided') return;
    if (s.paymentMethod === 'split') {
      const pd = s.paymentDetails;
      const explicitChannelsSum =
        (Number(pd?.kpayAmount) || 0) +
        (Number(pd?.waveAmount) || 0) +
        (Number(pd?.kbzAmount) || 0) +
        (Number(pd?.ayaAmount) || 0) +
        (Number(pd?.cbAmount) || 0) +
        (Number(pd?.yomaAmount) || 0);
      const cashPortion = Math.max(0, Number(pd?.cashAmount) || 0);
      const creditPortion = Math.max(0, Number(pd?.creditAmount) || 0);
      const digitalPortion =
        explicitChannelsSum > 0
          ? explicitChannelsSum
          : Math.max(0, (Number(s.grandTotal) || 0) - cashPortion - creditPortion);
      digitalSalesRevenue += digitalPortion;
    } else if (s.paymentMethod !== 'cash' && s.paymentMethod !== 'credit') {
      digitalSalesRevenue += Number(s.grandTotal) || 0;
    } else if (s.paymentMethod === 'credit' && s.paymentDetails?.downPaymentMethod && s.paymentDetails.downPaymentMethod !== 'cash') {
      digitalSalesRevenue += Number(s.paymentDetails.downPayment) || 0;
    }
  });

  // Inflow 1b: Customer Credit Repayments collected via Digital Channels (KPay, Wave, Bank)
  creditSales.forEach(c => {
    if (c.status === 'cancelled') return;
    (c.repayments || []).forEach(rep => {
      if (monthFilterYM && !rep.date?.startsWith(monthFilterYM)) return;
      if (rep.paymentMethod && rep.paymentMethod !== 'cash') {
        digitalSalesRevenue += Number(rep.amount) || 0;
      }
    });
  });

  // Inflow 1c: Customer Pre-Order Advance Deposits collected via Digital Channels
  let digitalPreOrderDepositRefunds = 0;
  if (typeof window !== 'undefined' && StorageService?.getPreOrders) {
    try {
      const allPreOrders = StorageService.getPreOrders();
      allPreOrders.forEach(po => {
        if (po.depositPaymentMethod && po.depositPaymentMethod !== 'cash' && (po.depositAmount || 0) > 0) {
          if (!monthFilterYM || po.orderDate?.startsWith(monthFilterYM)) {
            digitalSalesRevenue += Number(po.depositAmount) || 0;
          }
          if (po.depositRefunded) {
            const refundDateStr = po.depositRefundedAt || po.cancelledAt || po.orderDate || '';
            if (!monthFilterYM || refundDateStr.startsWith(monthFilterYM)) {
              digitalPreOrderDepositRefunds += Number(po.depositRefundAmount ?? po.depositAmount) || 0;
            }
          }
        }
      });
    } catch {
      // ignore if pre-orders unavailable
    }
  }

  // Outflows 1: Expenses paid strictly from Digital Cash Pool / Revenue Cash (excluding non-cash inventory asset write-offs)
  const targetExpenses = monthFilterYM
    ? expenses.filter(e => e.date?.startsWith(monthFilterYM))
    : expenses;

  const revenueCashExpenses = targetExpenses
    .filter(e => !e.isInventoryAssetLoss && (e.fundingSource === 'revenue_cash' || (!e.deductFromCashDrawer && e.paymentMethod !== 'cash')))
    .reduce((acc, e) => acc + (e.amount || 0), 0);

  // Outflows 2: Supplier Purchase Payments disbursed via Digital Cash Pool (KPay, Wave, KBZ, CB, AYA, Yoma)
  let actualPurchases = purchases;
  if (!actualPurchases || actualPurchases.length === 0) {
    if (typeof window !== 'undefined' && StorageService?.getPurchases) {
      try {
        actualPurchases = StorageService.getPurchases();
      } catch {
        actualPurchases = [];
      }
    } else {
      actualPurchases = [];
    }
  }

  const targetPurchases = monthFilterYM
    ? actualPurchases.filter(p => p.status !== 'draft' && p.status !== 'cancelled' && (p.date?.startsWith(monthFilterYM) || p.confirmedAt?.startsWith(monthFilterYM)))
    : actualPurchases.filter(p => p.status !== 'draft' && p.status !== 'cancelled');

  const digitalPurchasesOutflow = targetPurchases
    .filter(p => p.paymentMethod !== 'cash' && p.paymentMethod !== 'credit' && (p.amountPaid || 0) > 0)
    .reduce((acc, p) => acc + (p.amountPaid || 0), 0);

  // Outflows 3: Customer Refunds disbursed via Digital Cash Pool (KPay, Wave, Banks) + Digital Pre-Order Deposit Refunds
  let digitalRefundsOutflow = digitalPreOrderDepositRefunds;
  targetSales.forEach(s => {
    if (s.refundHistory && s.refundHistory.length > 0) {
      s.refundHistory.forEach(ref => {
        if (monthFilterYM && !ref.date?.startsWith(monthFilterYM)) return;
        const isDigitalRefund = 
          ref.refundFundingSource === 'digital_cash_pool' ||
          (ref.refundFundingSource !== 'cash_drawer' && 
           ref.refundMethod && 
           !ref.refundMethod.toLowerCase().includes('cash') &&
           ref.refundMethod.toLowerCase() !== 'store credit');
        if (isDigitalRefund) {
          const actualCashOut = ref.cashPayoutAmount !== undefined ? ref.cashPayoutAmount : (ref.totalRefundAmount || 0);
          digitalRefundsOutflow += actualCashOut;
        }
      });
    }
  });

  // Inflows 2: Owner Capital Injections (and unlinked Owner Drawings) in Digital Cash Pool from Personal Finance
  let digitalInjectionsNet = 0;
  if (typeof window !== 'undefined' && StorageService?.getPersonalTransactions) {
    try {
      const pTxs = StorageService.getPersonalTransactions();
      const targetPTxs = monthFilterYM
        ? pTxs.filter(t => t.date?.startsWith(monthFilterYM))
        : pTxs;

      targetPTxs.forEach(t => {
        if (t.type === 'injection_to_business' && t.syncWithBusiness !== false && t.businessFundingSource === 'digital_cash_pool') {
          digitalInjectionsNet += (t.amount || 0);
        } else if (
          t.type === 'drawing_from_business' &&
          t.syncWithBusiness !== false &&
          t.businessFundingSource === 'digital_cash_pool' &&
          (!t.linkedShopExpenseId || !targetExpenses.some(e => e.id === t.linkedShopExpenseId))
        ) {
          digitalInjectionsNet -= (t.amount || 0);
        }
      });
    } catch {
      digitalInjectionsNet = 0;
    }
  }

  // Transfers between Cash Drawer & Digital Cash Pool
  let digitalTransfersNet = 0;
  if (typeof window !== 'undefined' && StorageService?.getCashTransfers) {
    try {
      const allTransfers = StorageService.getCashTransfers();
      const targetTransfers = monthFilterYM
        ? allTransfers.filter(t => t.timestamp?.startsWith(monthFilterYM))
        : allTransfers;

      targetTransfers.forEach(t => {
        if (t.from === 'cash_drawer' && t.to === 'digital_cash_pool') {
          digitalTransfersNet += t.amount || 0;
        } else if (t.from === 'digital_cash_pool' && t.to === 'cash_drawer') {
          digitalTransfersNet -= t.amount || 0;
        }
      });
    } catch {
      digitalTransfersNet = 0;
    }
  }

  // Digital Bank Balances = Digital Sales Revenue + Digital Injections - Digital Expenses - Digital Purchases - Digital Refunds + Net Transfers from Drawer
  const digitalBankBalances = Math.max(0, digitalSalesRevenue + digitalInjectionsNet - revenueCashExpenses - digitalPurchasesOutflow - digitalRefundsOutflow + digitalTransfersNet);
  const totalRemainingCash = cashInDrawer + digitalBankBalances;

  // 5. Accounts Receivable (Outstanding Customer Credit Sales balance)
  const activeCredits = creditSales.filter(c => c.status !== 'cancelled' && c.status !== 'bad_debt');
  const accountsReceivable = activeCredits.reduce((acc, c) => acc + (c.remainingBalance || 0), 0);

  // 6. Total Running Capital
  // Total Running Capital = Remaining Stock (at cost) + Total Remaining Cash + Accounts Receivable
  const totalRunningCapital = remainingStockValuation + totalRemainingCash + accountsReceivable;

  return {
    cashInDrawer,
    digitalBankBalances,
    totalRemainingCash,
    remainingStockValuation,
    quarantinedStockValuation,
    accountsReceivable,
    totalRunningCapital,
    digitalSalesRevenue,
    revenueCashExpenses,
    digitalPurchasesOutflow,
    digitalRefundsOutflow,
    digitalInjectionsNet,
    digitalTransfersNet,
  };
}

/**
 * Calculates Net Profit by Capital Reconciliation:
 * Net Profit = (Ending Running Capital + Owner Drawings) - (Initial Capital + Capital Injections)
 */
export function calculateCapitalMatchNetProfit(
  initialCapital: number,
  endingRunningCapital: number,
  capitalInjections: number = 0,
  ownerDrawings: number = 0
): {
  netProfit: number;
  netMarginPercent: number;
  isProfitable: boolean;
} {
  const netProfit = (endingRunningCapital + ownerDrawings) - (initialCapital + capitalInjections);
  const netMarginPercent = initialCapital > 0 ? (netProfit / initialCapital) * 100 : 0;
  return {
    netProfit,
    netMarginPercent,
    isProfitable: netProfit >= 0,
  };
}
