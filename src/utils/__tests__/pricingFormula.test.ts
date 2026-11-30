import { describe, it, expect } from 'vitest';
import {
  calculateSellingPriceFromFormula,
  DEFAULT_FORMULA_CONFIG,
  parseBatchPriceList,
} from '../pricingFormula';

describe('Pricing Formula Calculations', () => {
  it('returns zeroed breakdown for 0 or negative cost', () => {
    const res = calculateSellingPriceFromFormula(0);
    expect(res.finalSellingPrice).toBe(0);
    expect(res.profit).toBe(0);
    expect(res.roundingMethod).toBe('exact');
  });

  it('applies low surcharge (+5,000) when R1 <= 999,999 and high surcharge (+10,000) when R1 > 999,999', () => {
    // base 500,000 -> r1 = 500,000 + (30,000 + 20,000) = 550,000 <= 999,999 -> +5,000 => 555,000 (exact)
    const low = calculateSellingPriceFromFormula(500_000, DEFAULT_FORMULA_CONFIG);
    expect(low.r1).toBe(550_000);
    expect(low.surcharge).toBe(5_000);
    expect(low.finalSellingPrice).toBe(555_000);
    expect(low.roundingMethod).toBe('exact');

    // base 1,000,000 -> r1 = 1,000,000 + (60,000 + 20,000) = 1,080,000 > 999,999 -> +10,000 => 1,090,000
    const high = calculateSellingPriceFromFormula(1_000_000, DEFAULT_FORMULA_CONFIG);
    expect(high.r1).toBe(1_080_000);
    expect(high.surcharge).toBe(10_000);
    expect(high.finalSellingPrice).toBe(1_090_000);
  });

  it('floors to thousand when 4th digit from right is 9, and ceils otherwise', () => {
    // Choose cost so r2 has 4th digit = 9 and remainder != 0:
    // base 250,100 -> r1Offset = round(15,006 + 20,000) = 35,006 -> r1 = 285,106 -> r2 = 290,106 (4th digit 0 -> ceil to 291,000)
    const ceiled = calculateSellingPriceFromFormula(250_100, DEFAULT_FORMULA_CONFIG);
    expect(ceiled.roundingMethod).toBe('ceil');
    expect(ceiled.finalSellingPrice).toBe(291_000);

    // base 249,100 -> r1Offset = round(14,946 + 20,000) = 34,946 -> r1 = 284,046 -> r2 = 289,046 (4th digit 9 -> floor to 289,000)
    const floored = calculateSellingPriceFromFormula(249_100, DEFAULT_FORMULA_CONFIG);
    expect(floored.fourthDigit).toBe(9);
    expect(floored.roundingMethod).toBe('floor');
    expect(floored.finalSellingPrice).toBe(289_000);
  });

  it('parses multi-line batch supplier price lists accurately', () => {
    const parsed = parseBatchPriceList(
      'iPhone 15 - 2,500,000\nSamsung A55: 900,000\nInvalid Line Without Number',
      DEFAULT_FORMULA_CONFIG
    );
    expect(parsed).toHaveLength(3);
    expect(parsed[0].cost).toBe(2_500_000);
    expect(parsed[0].result?.finalSellingPrice).toBeGreaterThan(2_500_000);
    expect(parsed[1].cost).toBe(900_000);
    expect(parsed[2].error).toBe('No valid price found');
  });
});
