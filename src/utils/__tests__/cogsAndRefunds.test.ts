import { describe, it, expect } from 'vitest';
import {
  resolveSaleItemUnitCost,
  isRevenueBearingSale,
  getSaleNetRevenue,
  getSaleItemActiveQuantity,
  getSaleItemNetRevenue,
} from '../reportUtils';
import { calculateCategoryProfitability } from '../serializedUtils';
import type { Product, Sale } from '../../types';

describe('COGS & Sale Cost Resolution', () => {
  it('preserves explicit 0 Ks cost snapshots instead of falling back to live catalog cost', () => {
    expect(resolveSaleItemUnitCost({ costPrice: 0 }, 500_000)).toBe(0);
  });

  it('returns 0 COGS for shop-funded FOC items already expensed at purchase time', () => {
    expect(
      resolveSaleItemUnitCost(
        { costPrice: 120_000, isFoc: true, focType: 'shop_funded_expensed' },
        120_000
      )
    ).toBe(0);
  });

  it('falls back to live catalog cost only when historical costPrice is missing or invalid', () => {
    expect(resolveSaleItemUnitCost({ costPrice: undefined }, 450_000)).toBe(450_000);
    expect(resolveSaleItemUnitCost({ costPrice: NaN }, 450_000)).toBe(450_000);
    expect(resolveSaleItemUnitCost({ costPrice: -100 }, 450_000)).toBe(450_000);
  });

  it('parses legacy numeric string costPrice values safely', () => {
    expect(resolveSaleItemUnitCost({ costPrice: '850000' as any }, 999_000)).toBe(850_000);
  });
});

describe('Refund & Net Revenue Calculations', () => {
  it('treats completed and partially_refunded sales as revenue-bearing, excluding refunded/voided', () => {
    expect(isRevenueBearingSale({ status: 'completed' })).toBe(true);
    expect(isRevenueBearingSale({ status: 'partially_refunded' })).toBe(true);
    expect(isRevenueBearingSale({ status: 'refunded' })).toBe(false);
    expect(isRevenueBearingSale({ status: 'voided' })).toBe(false);
  });

  it('deducts partial refund amount from net sale revenue and clamps at 0', () => {
    expect(
      getSaleNetRevenue({ status: 'completed', grandTotal: 1_500_000, totalRefundedAmount: 0 })
    ).toBe(1_500_000);
    expect(
      getSaleNetRevenue({
        status: 'partially_refunded',
        grandTotal: 1_500_000,
        totalRefundedAmount: 400_000,
      })
    ).toBe(1_100_000);
    expect(
      getSaleNetRevenue({
        status: 'partially_refunded',
        grandTotal: 500_000,
        totalRefundedAmount: 900_000,
      })
    ).toBe(0);
    expect(
      getSaleNetRevenue({ status: 'refunded', grandTotal: 1_500_000, totalRefundedAmount: 1_500_000 })
    ).toBe(0);
  });

  it('computes active item quantity and pro-rated net revenue after partial item refund', () => {
    expect(getSaleItemActiveQuantity({ quantity: 3, refundedQuantity: 1 })).toBe(2);
    expect(getSaleItemActiveQuantity({ quantity: 2, refundedQuantity: 5 })).toBe(0);

    // 3 units sold for 300,000 net (100,000 each); 1 unit refunded -> 200,000 net remaining
    expect(
      getSaleItemNetRevenue({
        quantity: 3,
        refundedQuantity: 1,
        unitPrice: 110_000,
        discount: 30_000,
        finalPrice: 300_000,
      })
    ).toBe(200_000);

    // FOC items always contribute 0 revenue
    expect(
      getSaleItemNetRevenue({
        quantity: 1,
        unitPrice: 50_000,
        discount: 0,
        finalPrice: 50_000,
        isFoc: true,
      })
    ).toBe(0);
  });

  it('calculates category profitability (revenue, COGS, gross profit) accurately across partial refunds and voided sales', () => {
    const products: Product[] = [
      {
        id: 'prod-iphone',
        name: 'iPhone 15 Pro',
        brand: 'Apple',
        model: 'iPhone 15 Pro',
        category: 'brand_new_phones',
        sku: 'APP-IP15P',
        barcode: '111111',
        costPrice: 3_000_000,
        sellingPrice: 3_500_000,
        stock: 5,
        minStockAlert: 1,
        condition: 'brand_new',
        warrantyMonths: 12,
      },
      {
        id: 'prod-case',
        name: 'MagSafe Case',
        brand: 'Apple',
        model: 'MagSafe Case',
        category: 'accessories_gadgets',
        sku: 'APP-CASE',
        barcode: '222222',
        costPrice: 20_000,
        sellingPrice: 50_000,
        stock: 20,
        minStockAlert: 5,
        condition: 'brand_new',
        warrantyMonths: 0,
      },
    ];

    const sales: Sale[] = [
      {
        id: 'sale-1',
        invoiceNumber: 'INV-001',
        date: '2026-11-10T10:00:00.000Z',
        customerName: 'Walk-in',
        customerPhone: '0900000001',
        items: [
          {
            productId: 'prod-iphone',
            name: 'iPhone 15 Pro',
            brand: 'Apple',
            category: 'brand_new_phones',
            quantity: 1,
            unitPrice: 3_500_000,
            costPrice: 3_100_000, // historical batch cost differs from catalog cost
            discount: 100_000,
            finalPrice: 3_400_000,
            warrantyPeriod: '12 Months',
          },
          {
            productId: 'prod-case',
            name: 'MagSafe Case',
            brand: 'Apple',
            category: 'accessories_gadgets',
            quantity: 2,
            refundedQuantity: 1, // 1 of 2 cases refunded
            unitPrice: 50_000,
            costPrice: 20_000,
            discount: 0,
            finalPrice: 100_000,
            warrantyPeriod: 'No Warranty',
          },
        ],
        subtotal: 3_600_000,
        discountTotal: 100_000,
        taxTotal: 0,
        taxRate: 0,
        grandTotal: 3_500_000,
        totalRefundedAmount: 50_000,
        paymentMethod: 'cash',
        amountPaid: 3_500_000,
        balanceDue: 0,
        pointsEarned: 0,
        pointsRedeemed: 0,
        soldBy: 'Cashier A',
        status: 'partially_refunded',
      },
      {
        id: 'sale-void',
        invoiceNumber: 'INV-002',
        date: '2026-11-10T11:00:00.000Z',
        customerName: 'Void Test',
        customerPhone: '0900000002',
        items: [
          {
            productId: 'prod-iphone',
            name: 'iPhone 15 Pro',
            brand: 'Apple',
            category: 'brand_new_phones',
            quantity: 1,
            unitPrice: 3_500_000,
            costPrice: 3_000_000,
            discount: 0,
            finalPrice: 3_500_000,
            warrantyPeriod: '12 Months',
          },
        ],
        subtotal: 3_500_000,
        discountTotal: 0,
        taxTotal: 0,
        taxRate: 0,
        grandTotal: 3_500_000,
        paymentMethod: 'cash',
        amountPaid: 3_500_000,
        balanceDue: 0,
        pointsEarned: 0,
        pointsRedeemed: 0,
        soldBy: 'Cashier A',
        status: 'voided',
      },
    ];

    const prof = calculateCategoryProfitability(sales, products);
    // Phone: rev 3,400,000, cost 3,100,000 (uses historical snapshot) -> profit 300,000
    // Case (1 active): rev 50,000, cost 20,000 -> profit 30,000
    // Voided sale must be excluded
    expect(prof.totalStoreRevenue).toBe(3_450_000);
    expect(prof.totalStoreCogs).toBe(3_120_000);
    expect(prof.totalStoreGrossProfit).toBe(330_000);
    expect(prof.totalUnitsSold).toBe(2);
  });
});
