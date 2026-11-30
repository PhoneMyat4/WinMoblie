import { describe, it, expect } from 'vitest';
import {
  getAllSerializedDevices,
  findDeviceByImeiOrSerial,
  calculateShiftReconciliation,
} from '../serializedUtils';
import {
  getProductTotalStockCostValuation,
  getProductQuarantinedCostValuation,
  calculateRunningCapital,
} from '../capitalUtils';
import type { CashDrawerRecord, ExpenseRecord, Product, Sale } from '../../types';

describe('IMEI Lifecycle & Specific-Identification Stock Costing', () => {
  const samplePhone: Product = {
    id: 'prod-s24',
    name: 'Samsung Galaxy S24 Ultra',
    brand: 'Samsung',
    model: 'Galaxy S24 Ultra',
    category: 'brand_new_phones',
    sku: 'SAM-S24U',
    barcode: '8800123',
    costPrice: 3_000_000,
    sellingPrice: 3_600_000,
    stock: 2,
    quarantinedStock: 1,
    quarantinedImeis: ['359900000000003'],
    minStockAlert: 1,
    condition: 'brand_new',
    warrantyMonths: 12,
    imeiPairs: [
      { imei1: '359900000000001', imei2: '359900000000101', costPrice: 2_900_000, status: 'In Stock' },
      { imei1: '359900000000002', imei2: '359900000000102', costPrice: 3_150_000, status: 'In Stock' },
      { imei1: '359900000000003', costPrice: 3_050_000, status: 'Quarantined' },
      { imei1: '359900000000004', costPrice: 2_800_000, status: 'Sold' },
    ],
  };

  it('values sellable stock and quarantined stock using per-IMEI batch costs', () => {
    // Only the 2 active In Stock IMEIs count: 2,900,000 + 3,150,000 = 6,050,000
    expect(getProductTotalStockCostValuation(samplePhone)).toBe(6_050_000);
    // Quarantined IMEI uses its own 3,050,000 batch cost
    expect(getProductQuarantinedCostValuation(samplePhone)).toBe(3_050_000);
  });

  it('tracks an IMEI from inventory -> sold -> warranty expiry and looks up by IMEI1, IMEI2, or invoice', () => {
    const sale: Sale = {
      id: 'sale-imei-1',
      invoiceNumber: 'INV-2026-0100',
      date: '2026-06-15T05:00:00.000Z',
      customerName: 'U Ba',
      customerPhone: '0912345678',
      items: [
        {
          productId: 'prod-s24',
          name: 'Samsung Galaxy S24 Ultra',
          brand: 'Samsung',
          category: 'brand_new_phones',
          quantity: 1,
          unitPrice: 3_600_000,
          costPrice: 2_900_000,
          discount: 0,
          finalPrice: 3_600_000,
          warrantyPeriod: '12 Months',
          imei: '359900000000001',
          imei2: '359900000000101',
        },
      ],
      subtotal: 3_600_000,
      discountTotal: 0,
      taxTotal: 0,
      taxRate: 0,
      grandTotal: 3_600_000,
      paymentMethod: 'kpay',
      amountPaid: 3_600_000,
      balanceDue: 0,
      pointsEarned: 0,
      pointsRedeemed: 0,
      soldBy: 'Cashier 1',
      status: 'completed',
    };

    const devices = getAllSerializedDevices([samplePhone], [sale], []);
    const byImei1 = findDeviceByImeiOrSerial('359900000000001', devices);
    const byImei2 = findDeviceByImeiOrSerial('359900000000101', devices);
    const byInv = findDeviceByImeiOrSerial('INV-2026-0100', devices);

    expect(byImei1).toBeDefined();
    expect(byImei1?.status).toBe('Sold');
    expect(byImei1?.soldCustomerName).toBe('U Ba');
    expect(byImei1?.warrantyExpiry?.startsWith('2027-06-15')).toBe(true);
    expect(byImei2?.imei).toBe('359900000000001');
    expect(byInv?.imei).toBe('359900000000001');
  });

  it('restores IMEI status to In Stock when that specific IMEI is refunded', () => {
    const refundedSale: Sale = {
      id: 'sale-imei-2',
      invoiceNumber: 'INV-2026-0101',
      date: '2026-06-16T05:00:00.000Z',
      customerName: 'Daw Mya',
      customerPhone: '0987654321',
      items: [
        {
          productId: 'prod-s24',
          name: 'Samsung Galaxy S24 Ultra',
          brand: 'Samsung',
          category: 'brand_new_phones',
          quantity: 1,
          refundedQuantity: 1,
          refundedImeis: ['359900000000002'],
          unitPrice: 3_600_000,
          costPrice: 3_150_000,
          discount: 0,
          finalPrice: 3_600_000,
          warrantyPeriod: '12 Months',
          imei: '359900000000002',
        },
      ],
      subtotal: 3_600_000,
      discountTotal: 0,
      taxTotal: 0,
      taxRate: 0,
      grandTotal: 3_600_000,
      totalRefundedAmount: 3_600_000,
      paymentMethod: 'cash',
      amountPaid: 3_600_000,
      balanceDue: 0,
      pointsEarned: 0,
      pointsRedeemed: 0,
      soldBy: 'Cashier 1',
      status: 'refunded',
      refundReason: 'Changed mind',
      refundedAt: '2026-06-16T07:00:00.000Z',
      refundedBy: 'Manager',
    };

    const devices = getAllSerializedDevices([samplePhone], [refundedSale], []);
    const returned = findDeviceByImeiOrSerial('359900000000002', devices);
    expect(returned?.status).toBe('In Stock');
    expect(returned?.history.some((h) => h.action === 'refunded')).toBe(true);
  });
});

describe('POS Shift Reconciliation & Running Capital', () => {
  it('reconciles opening float, cash/split sales, drawer expenses, partial cash refund, and variance', () => {
    const shiftDate = '2026-11-20';
    const drawer: CashDrawerRecord = {
      id: 'shift-1',
      date: shiftDate,
      openedAt: '2026-11-20T02:30:00.000Z', // 09:00 MMT
      openedBy: 'Cashier A',
      status: 'open',
      openingFloat: 200_000,
      openingBalance: 200_000,
      cashSales: 0,
      expectedInDrawer: 0,
      cashInManual: [
        { amount: 50_000, reason: 'Owner change top-up', time: '2026-11-20T03:00:00.000Z', entryType: 'manual' },
      ],
      cashOutManual: [
        { amount: 20_000, reason: 'Safe drop', time: '2026-11-20T05:00:00.000Z', entryType: 'manual' },
      ],
    };

    const sales: Sale[] = [
      {
        id: 's-cash',
        invoiceNumber: 'INV-1',
        date: '2026-11-20T04:00:00.000Z',
        customerName: 'A',
        customerPhone: '0900000010',
        items: [],
        subtotal: 300_000,
        discountTotal: 0,
        taxTotal: 0,
        taxRate: 0,
        grandTotal: 300_000,
        paymentMethod: 'cash',
        amountPaid: 300_000,
        balanceDue: 0,
        pointsEarned: 0,
        pointsRedeemed: 0,
        soldBy: 'Cashier A',
        status: 'completed',
      },
      {
        id: 's-split',
        invoiceNumber: 'INV-2',
        date: '2026-11-20T04:30:00.000Z',
        customerName: 'B',
        customerPhone: '0900000011',
        items: [],
        subtotal: 500_000,
        discountTotal: 0,
        taxTotal: 0,
        taxRate: 0,
        grandTotal: 500_000,
        paymentMethod: 'split',
        paymentDetails: { cashAmount: 100_000, kpayAmount: 400_000 },
        amountPaid: 500_000,
        balanceDue: 0,
        pointsEarned: 0,
        pointsRedeemed: 0,
        soldBy: 'Cashier A',
        status: 'completed',
      },
      {
        id: 's-part-ref',
        invoiceNumber: 'INV-3',
        date: '2026-11-20T05:30:00.000Z',
        customerName: 'C',
        customerPhone: '0900000012',
        items: [],
        subtotal: 200_000,
        discountTotal: 0,
        taxTotal: 0,
        taxRate: 0,
        grandTotal: 200_000,
        totalRefundedAmount: 80_000,
        paymentMethod: 'cash',
        amountPaid: 200_000,
        balanceDue: 0,
        pointsEarned: 0,
        pointsRedeemed: 0,
        soldBy: 'Cashier A',
        status: 'partially_refunded',
        refundedAt: '2026-11-20T06:00:00.000Z',
      },
    ];

    const expenses: ExpenseRecord[] = [
      {
        id: 'exp-1',
        voucherNumber: 'EXP-1',
        date: '2026-11-20T04:15:00.000Z',
        title: 'Lunch',
        category: 'meals',
        amount: 30_000,
        paymentMethod: 'cash',
        recordedBy: 'Cashier A',
        deductFromCashDrawer: true,
        fundingSource: 'cash_drawer',
      },
      {
        id: 'exp-digital',
        voucherNumber: 'EXP-2',
        date: '2026-11-20T04:20:00.000Z',
        title: 'Internet Bill',
        category: 'utilities',
        amount: 60_000,
        paymentMethod: 'kpay',
        recordedBy: 'Manager',
        deductFromCashDrawer: false,
        fundingSource: 'revenue_cash',
      },
    ];

    // Expected cash = 200k float + (300k + 100k + 200k cash sales) + 50k manual in - 20k manual out - 30k drawer exp - 80k partial cash refund = 720,000
    const rec = calculateShiftReconciliation(shiftDate, sales, drawer, expenses, 715_000);
    expect(rec.cashSalesTotal).toBe(600_000);
    expect(rec.digitalSales.kpay).toBe(400_000);
    expect(rec.expensesCashTotal).toBe(30_000);
    expect(rec.refundsCashTotal).toBe(80_000);
    expect(rec.expectedCashTotal).toBe(720_000);
    expect(rec.variance).toBe(-5_000);
    expect(rec.varianceStatus).toBe('shortage');

    // Running capital digital pool: 400k kpay sale - 60k digital expense = 340,000
    const cap = calculateRunningCapital([], { ...drawer, expectedInDrawer: 720_000 }, [], expenses, sales);
    expect(cap.cashInDrawer).toBe(720_000);
    expect(cap.digitalBankBalances).toBe(340_000);
    expect(cap.totalRemainingCash).toBe(1_060_000);
    expect(cap.totalRunningCapital).toBe(1_060_000);
  });
});
