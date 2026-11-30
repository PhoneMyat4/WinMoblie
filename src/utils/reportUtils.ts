import { Sale, SaleItem, Product, Customer, ProductCategory, PaymentMethod } from '../types';
import { canonicalCategory } from '../data/categoryTaxonomy';
import { toMmtDateString } from './formatters';

/**
 * Resolves the historical unit cost of a SaleItem without clobbering valid 0 Ks
 * cost snapshots (e.g., supplier bonus stock or zero-cost promo items) with live
 * catalog costs.
 *
 * Only falls back to `fallbackCatalogCost` when `item.costPrice` is genuinely
 * missing/unset (undefined, null, empty, NaN, or negative) on legacy records.
 */
export function resolveSaleItemUnitCost(
  item: Pick<SaleItem, 'costPrice' | 'isFoc' | 'focType'>,
  fallbackCatalogCost = 0
): number {
  // Double-deduction guard: shop-funded FOC items expensed at purchase time have 0 COGS at sale
  if (item.isFoc && item.focType === 'shop_funded_expensed') {
    return 0;
  }

  // Trust any valid finite non-negative recorded snapshot, explicitly preserving 0 Ks
  if (typeof item.costPrice === 'number' && Number.isFinite(item.costPrice) && item.costPrice >= 0) {
    return item.costPrice;
  }

  // Handle numeric strings that may exist in legacy serialized records
  if (item.costPrice !== undefined && item.costPrice !== null && (item.costPrice as unknown) !== '') {
    const parsed = Number(item.costPrice);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }

  return typeof fallbackCatalogCost === 'number' && Number.isFinite(fallbackCatalogCost) && fallbackCatalogCost >= 0
    ? fallbackCatalogCost
    : 0;
}

export function isRevenueBearingSale(sale: Pick<Sale, 'status'> | null | undefined): boolean {
  return Boolean(sale && (sale.status === 'completed' || sale.status === 'partially_refunded'));
}

export function getSaleNetRevenue(sale: Pick<Sale, 'status' | 'grandTotal' | 'totalRefundedAmount'>): number {
  if (!isRevenueBearingSale(sale)) return 0;
  const gross = Math.max(0, Number(sale.grandTotal) || 0);
  const refunded = sale.status === 'partially_refunded' ? Math.max(0, Number(sale.totalRefundedAmount) || 0) : 0;
  return Math.max(0, gross - Math.min(gross, refunded));
}

export function getSaleItemActiveQuantity(item: Pick<SaleItem, 'quantity' | 'refundedQuantity'>): number {
  const qty = Math.max(0, Number(item.quantity) || 0);
  const refunded = Math.max(0, Number(item.refundedQuantity) || 0);
  return Math.max(0, qty - Math.min(qty, refunded));
}

export function getSaleItemNetRevenue(
  item: Pick<SaleItem, 'quantity' | 'refundedQuantity' | 'unitPrice' | 'discount' | 'finalPrice' | 'isFoc'>
): number {
  if (item.isFoc) return 0;
  const origQty = Math.max(1, Number(item.quantity) || 1);
  const activeQty = getSaleItemActiveQuantity(item);
  if (activeQty <= 0) return 0;
  const fullLineNet = item.finalPrice !== undefined
    ? Math.max(0, Number(item.finalPrice) || 0)
    : Math.max(0, (Number(item.unitPrice) || 0) * origQty - (Number(item.discount) || 0));
  if (activeQty >= origQty) return fullLineNet;
  return Math.round((fullLineNet / origQty) * activeQty);
}

export type TimeframePreset = 
  | 'today'
  | 'yesterday'
  | 'last_7_days'
  | 'this_month'
  | 'last_30_days'
  | 'last_month'
  | 'this_year'
  | 'all_time'
  | 'custom';

export interface DateRange {
  startDate: Date;
  endDate: Date;
  label: string;
}

export function getDateRangeBounds(
  preset: TimeframePreset,
  customStartStr?: string,
  customEndStr?: string
): DateRange {
  const now = new Date();
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
  const endOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);

  switch (preset) {
    case 'today': {
      return {
        startDate: startOfDay(now),
        endDate: endOfDay(now),
        label: 'Today',
      };
    }
    case 'yesterday': {
      const yesterday = new Date(now);
      yesterday.setDate(now.getDate() - 1);
      return {
        startDate: startOfDay(yesterday),
        endDate: endOfDay(yesterday),
        label: 'Yesterday',
      };
    }
    case 'last_7_days': {
      const start = new Date(now);
      start.setDate(now.getDate() - 6);
      return {
        startDate: startOfDay(start),
        endDate: endOfDay(now),
        label: 'Last 7 Days',
      };
    }
    case 'this_month': {
      const start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
      return {
        startDate: start,
        endDate: endOfDay(now),
        label: 'This Month',
      };
    }
    case 'last_30_days': {
      const start = new Date(now);
      start.setDate(now.getDate() - 29);
      return {
        startDate: startOfDay(start),
        endDate: endOfDay(now),
        label: 'Last 30 Days',
      };
    }
    case 'last_month': {
      const firstDayLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
      const lastDayLastMonth = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
      return {
        startDate: firstDayLastMonth,
        endDate: lastDayLastMonth,
        label: 'Last Month',
      };
    }
    case 'this_year': {
      const start = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0);
      return {
        startDate: start,
        endDate: endOfDay(now),
        label: 'This Year (YTD)',
      };
    }
    case 'all_time': {
      return {
        startDate: new Date(2020, 0, 1, 0, 0, 0, 0),
        endDate: new Date(2030, 11, 31, 23, 59, 59, 999),
        label: 'All Time History',
      };
    }
    case 'custom': {
      if (customStartStr && customEndStr) {
        const parseCalendarDate = (s: string) => {
          const parts = s.trim().split('-').map(Number);
          if (parts.length === 3 && !parts.some(isNaN)) {
            return new Date(parts[0], parts[1] - 1, parts[2]);
          }
          return new Date(s);
        };
        const start = parseCalendarDate(customStartStr);
        const end = parseCalendarDate(customEndStr);
        return {
          startDate: startOfDay(start),
          endDate: endOfDay(end),
          label: `${customStartStr} to ${customEndStr}`,
        };
      }
      // default to last 30 days if not set
      const start = new Date(now);
      start.setDate(now.getDate() - 29);
      return {
        startDate: startOfDay(start),
        endDate: endOfDay(now),
        label: 'Custom Range',
      };
    }
    default:
      return {
        startDate: startOfDay(now),
        endDate: endOfDay(now),
        label: 'Today',
      };
  }
}

export function filterSalesByTimeframe(
  sales: Sale[],
  startDate: Date,
  endDate: Date
): Sale[] {
  return sales.filter((sale) => {
    const saleDate = new Date(sale.date);
    return saleDate >= startDate && saleDate <= endDate;
  });
}

export interface SoldItemAggregate {
  productId: string;
  name: string;
  brand: string;
  category: ProductCategory;
  unitsSold: number;
  totalRevenue: number;
  totalCost: number;
  grossProfit: number;
  profitMarginPercent: number;
  averagePrice: number;
  currentStock: number;
  minStockAlert: number;
  condition: string;
  hasImei: boolean;
  orderCount: number;
}

export function computeMostSoldItems(
  sales: Sale[],
  products: Product[],
  categoryFilter: string = 'all'
): SoldItemAggregate[] {
  const itemMap = new Map<string, {
    productId: string;
    name: string;
    brand: string;
    category: ProductCategory;
    unitsSold: number;
    totalRevenue: number;
    totalCost: number;
    orderCount: number;
  }>();

  const prodMap = new Map<string, Product>();
  products.forEach(p => prodMap.set(p.id, p));

  sales.forEach((sale) => {
    // Include completed & partially refunded sales, excluding returned item quantities
    if (isRevenueBearingSale(sale)) {
      sale.items.forEach((item) => {
        const activeQty = getSaleItemActiveQuantity(item);
        if (activeQty <= 0) return;

        const itemCanonical = canonicalCategory(item.category);
        if (categoryFilter !== 'all' && itemCanonical !== canonicalCategory(categoryFilter)) {
          return;
        }

        const key = item.productId || item.name;
        const existing = itemMap.get(key);
        const rev = getSaleItemNetRevenue(item);
        const fallbackCost = prodMap.get(item.productId)?.costPrice ?? 0;
        const cost = resolveSaleItemUnitCost(item, fallbackCost) * activeQty;

        if (existing) {
          existing.unitsSold += activeQty;
          existing.totalRevenue += rev;
          existing.totalCost += cost;
          existing.orderCount += 1;
        } else {
          itemMap.set(key, {
            productId: item.productId,
            name: item.name,
            brand: item.brand,
            category: itemCanonical,
            unitsSold: activeQty,
            totalRevenue: rev,
            totalCost: cost,
            orderCount: 1,
          });
        }
      });
    }
  });

  const results: SoldItemAggregate[] = [];

  itemMap.forEach((val) => {
    const matchedProduct = prodMap.get(val.productId) || products.find(p => p.name.toLowerCase() === val.name.toLowerCase());
    const grossProfit = val.totalRevenue - val.totalCost;
    const profitMarginPercent = val.totalRevenue > 0 ? (grossProfit / val.totalRevenue) * 100 : 0;
    const averagePrice = val.unitsSold > 0 ? val.totalRevenue / val.unitsSold : 0;

    results.push({
      productId: val.productId,
      name: val.name,
      brand: val.brand || matchedProduct?.brand || 'Unknown',
      category: val.category || matchedProduct?.category || 'accessories',
      unitsSold: val.unitsSold,
      totalRevenue: val.totalRevenue,
      totalCost: val.totalCost,
      grossProfit,
      profitMarginPercent,
      averagePrice,
      currentStock: matchedProduct ? matchedProduct.stock : 0,
      minStockAlert: matchedProduct ? matchedProduct.minStockAlert : 0,
      condition: matchedProduct ? matchedProduct.condition : 'brand_new',
      hasImei: matchedProduct ? Boolean(matchedProduct.imeiList && matchedProduct.imeiList.length > 0) : false,
      orderCount: val.orderCount,
    });
  });

  // Default sort by units sold descending
  return results.sort((a, b) => b.unitsSold - a.unitsSold);
}

export function exportToCsv(filename: string, headers: string[], rows: (string | number)[][]) {
  const escapeCsv = (str: string | number) => {
    if (str === null || str === undefined) return '""';
    const s = String(str).replace(/"/g, '""');
    return `"${s}"`;
  };

  const csvContent = [
    headers.map(escapeCsv).join(','),
    ...rows.map(row => row.map(escapeCsv).join(','))
  ].join('\r\n');

  const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', `${filename}_${toMmtDateString()}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
