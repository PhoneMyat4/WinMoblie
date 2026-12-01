import { describe, it, expect } from 'vitest';
import {
  findExactVariantMatch,
  findSisterVariants,
  getProductVariantKey,
  isSameProductVariant,
} from '../variantUtils';
import { extractCleanModelName } from '../../components/modals/NewProductModal';
import type { Product } from '../../types';

const makeAccessory = (overrides: Partial<Product> = {}): Product => ({
  id: 'acc-1',
  name: 'c17',
  brand: 'C17',
  model: 'c17',
  category: 'accessories_gadgets',
  subCategory: 'Car charger',
  sku: 'CC-C17-C17',
  barcode: '880000001',
  costPrice: 5_000,
  sellingPrice: 12_000,
  stock: 4,
  minStockAlert: 1,
  condition: 'brand_new',
  warrantyMonths: 0,
  ...overrides,
});

describe('Variant Matching & Brand == Model Handling', () => {
  it('does not collapse model name to empty when brand equals model (e.g. C17 / c17) or is a word prefix (Mi / Mini Fan)', () => {
    expect(extractCleanModelName('c17', 'C17')).toBe('c17');
    expect(extractCleanModelName('C17 c17', 'C17')).toBe('c17');
    expect(extractCleanModelName('Mini Fan', 'Mi')).toBe('Mini Fan');
    expect(extractCleanModelName('Mi Mini Fan', 'Mi')).toBe('Mini Fan');

    const key = getProductVariantKey({
      name: 'c17',
      brand: 'C17',
      category: 'accessories_gadgets',
      subCategory: 'Car charger',
      childCategory: '30W',
    });
    expect(key).toContain('name:c17');
  });

  it('finds sister variants even when brand and model share the same name (C17 / c17)', () => {
    const existing = makeAccessory();
    const sisters = findSisterVariants([existing], 'c17', 'C17');
    expect(sisters).toHaveLength(1);
    expect(sisters[0].id).toBe('acc-1');
  });

  it('matches non-phone items with empty childCategory in findExactVariantMatch when existing item also has empty childCategory', () => {
    const existingNoChild = makeAccessory({ id: 'acc-empty-child', childCategory: undefined, variant: undefined });
    const existingWithChild = makeAccessory({
      id: 'acc-30w',
      name: 'Baseus Car Charger',
      brand: 'Baseus',
      model: 'Car Charger',
      childCategory: '30W',
    });

    // Empty childCategory form matches existing product without childCategory
    const match = findExactVariantMatch([existingNoChild, existingWithChild], {
      name: 'c17',
      brand: 'C17',
      category: 'accessories_gadgets',
      subCategory: 'Car charger',
      condition: 'brand_new',
    });
    expect(match?.id).toBe('acc-empty-child');

    // Empty childCategory form must NEVER match a product that has a defined childCategory
    const shouldNotMatchDefined = findExactVariantMatch([existingWithChild], {
      name: 'Car Charger',
      brand: 'Baseus',
      category: 'accessories_gadgets',
      subCategory: 'Car charger',
      condition: 'brand_new',
    });
    expect(shouldNotMatchDefined).toBeUndefined();

    // Different subcategory should not match
    const diffSub = findExactVariantMatch([existingNoChild], {
      name: 'c17',
      brand: 'C17',
      category: 'accessories_gadgets',
      subCategory: 'USB Cable',
      condition: 'brand_new',
    });
    expect(diffSub).toBeUndefined();
  });

  it('still prevents startup/import auto-merging of legacy distinct products lacking childCategory via isSameProductVariant', () => {
    const itemA = makeAccessory({ id: 'acc-a' });
    const itemB = makeAccessory({ id: 'acc-b' });
    expect(isSameProductVariant(itemA, itemB)).toBe(false);
    expect(isSameProductVariant(itemA, itemA)).toBe(true);
  });

  it('never matches an existing item when model/name is empty even if brand equals the existing item name', () => {
    const existing = makeAccessory({
      id: 'cgc-1',
      name: 'Cgc-note14pro',
      brand: 'Cgc-note14pro',
      model: 'Cgc-note14pro',
      subCategory: 'Camera glass cover',
    });
    expect(
      findExactVariantMatch([existing], {
        name: '',
        brand: 'Cgc-note14pro',
        category: 'accessories_gadgets',
        subCategory: 'Camera glass cover',
        condition: 'brand_new',
      })
    ).toBeUndefined();
  });
});
