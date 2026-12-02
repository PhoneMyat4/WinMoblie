import React, { useState, useMemo, useEffect, useRef } from 'react';
import { Package, X, Plus, Trash2, Check, Barcode, Smartphone, Layers, Sparkles, RefreshCw, Camera, ChevronRight, Calculator, TrendingUp, Globe, ExternalLink, AlertTriangle, Gift, Calendar, Store, Zap, Facebook, Copy, CheckCircle2, ClipboardList } from 'lucide-react';
import { Product, ProductCategory, DeviceCondition, ShopSettings, ImeiPair } from '../../types';
import { formatImei } from '../../utils/formatters';
import { 
  findExactVariantMatch, 
  findSisterVariants, 
  generateVariantSku, 
  formatVariantSpecsSummary,
  extractNormalizedRam,
  extractNormalizedRom,
  normalizeVariantText,
  StructuredSkuSpecs
} from '../../utils/variantUtils';
import { BoxScannerModal } from './BoxScannerModal';
import { PriceFormulaModal } from './PriceFormulaModal';
import { ExtractedBoxSpecs } from '../../utils/boxScannerService';
import { ProductPhotoUploader } from '../common/ProductPhotoUploader';
import { authenticatedFetch } from '../../utils/apiClient';
import { 
  calculateSellingPriceFromFormula, 
  loadFormulaConfig 
} from '../../utils/pricingFormula';
import { StorageService } from '../../utils/storage';
import {
  CANONICAL_CATEGORIES,
  canonicalCategory,
  isPhoneCategory,
  getSubCategoriesForCategory,
  getBrandsForCategory,
  getModelsForBrand,
  getColorsForModel
} from '../../data/categoryTaxonomy';
import { GEMINI_TEXT_DEFAULT } from '../../config/aiModels';

interface NewProductModalProps {
  settings: ShopSettings;
  editingProduct?: Product | null;
  products?: Product[];
  zIndexClass?: string;
  modalTitle?: string;
  modalSubtitle?: string;
  keepOpenOnAdd?: boolean;
  onClose: () => void;
  onSave: (product: Product) => void;
}

interface SessionAddedEntry {
  id: string;
  name: string;
  specs: string;
  sku: string;
  barcode: string;
  stockAdded: number;
  costPrice: number;
  sellingPrice: number;
  action: 'new' | 'restocked';
  addedAt: string;
}

const RAM_PRESETS = ['-', '4GB', '6GB', '8GB', '12GB', '14GB', '16GB', '18GB', '24GB'];
const ROM_PRESETS = ['32GB', '64GB', '128GB', '256GB', '512GB', '1TB', '2TB'];

/**
 * Strips the brand prefix from a model name or product title so the model input
 * and dropdown remain clean (e.g. "Redmi A7pro" under brand "Redmi" -> "A7pro").
 */
export const extractCleanModelName = (rawNameOrModel: string | undefined, brandName: string | undefined): string => {
  if (!rawNameOrModel || !rawNameOrModel.trim()) return '';
  const trimmed = rawNameOrModel.trim();
  if (!brandName || !brandName.trim()) return trimmed;
  const brandPattern = new RegExp(`^${brandName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+`, 'i');
  return trimmed.replace(brandPattern, '').trim() || trimmed;
};

export const NewProductModal: React.FC<NewProductModalProps> = ({
  settings,
  editingProduct,
  products = [],
  zIndexClass = 'z-50',
  modalTitle,
  modalSubtitle,
  keepOpenOnAdd = false,
  onClose,
  onSave,
}) => {
  const initialBrand = editingProduct?.brand || '';
  const initialCleanModel = extractCleanModelName(editingProduct?.model || editingProduct?.name, initialBrand);
  const [brand, setBrand] = useState<string>(initialBrand);
  const [model, setModel] = useState<string>(initialCleanModel || editingProduct?.model || '');
  const [name, setName] = useState<string>(initialCleanModel || editingProduct?.name || '');
  const [category, setCategory] = useState<ProductCategory>(
    editingProduct?.category ? canonicalCategory(editingProduct.category) : 'brand_new_phones'
  );
  const [subCategory, setSubCategory] = useState<string>(editingProduct?.subCategory || '');
  const [condition, setCondition] = useState<DeviceCondition>(editingProduct?.condition || 'brand_new');
  const [sku, setSku] = useState<string>(() => editingProduct?.sku || '');
  const [isSkuAutoSync, setIsSkuAutoSync] = useState<boolean>(() => !editingProduct);
  const [barcode, setBarcode] = useState<string>(
    () => editingProduct?.barcode || StorageService.generateUniqueBarcode(products.length > 0 ? products : undefined)
  );
  const [ram, setRam] = useState<string>(editingProduct?.ram || '-');
  const [rom, setRom] = useState<string>(editingProduct?.rom || editingProduct?.storage?.split('/')?.pop()?.trim() || '128GB');
  const [color, setColor] = useState<string>(editingProduct?.color || 'Black');
  const [batteryHealth, setBatteryHealth] = useState<number>(editingProduct?.batteryHealth || 100);
  const [costPrice, setCostPrice] = useState<number>(editingProduct?.costPrice || 0);
  const [sellingPrice, setSellingPrice] = useState<number>(editingProduct?.sellingPrice || 0);
  const [stock, setStock] = useState<number>(editingProduct?.stock || 1);
  const [minStockAlert, setMinStockAlert] = useState<number | string>(
    editingProduct?.minStockAlert !== undefined ? editingProduct.minStockAlert : 0
  );
  const [warrantyMonths, setWarrantyMonths] = useState<number>(editingProduct?.warrantyMonths ?? 12);
  const [description, setDescription] = useState<string>(editingProduct?.description || '');
  const [dualImei, setDualImei] = useState<boolean>(editingProduct?.dualImei ?? true);
  const [imageUrl, setImageUrl] = useState<string | undefined>(editingProduct?.imageUrl);
  const [childCategory, setChildCategory] = useState<string>(
    editingProduct?.childCategory || editingProduct?.variant || ''
  );
  const [isGiftItem, setIsGiftItem] = useState<boolean>(editingProduct?.isGiftItem || false);
  const [focType, setFocType] = useState<'supplier_bonus' | 'shop_funded_asset' | 'shop_funded_expensed'>(
    editingProduct?.focType || 'supplier_bonus'
  );

  // Initialize IMEI pairs
  const initialImeiPairs = useMemo<ImeiPair[]>(() => {
    if (editingProduct?.imeiPairs && editingProduct.imeiPairs.length > 0) {
      return editingProduct.imeiPairs;
    }
    if (editingProduct?.imeiList && editingProduct.imeiList.length > 0) {
      return editingProduct.imeiList.map(item => {
        if (item.includes('|')) {
          const parts = item.split('|').map(s => s.trim());
          return { imei1: parts[0], imei2: parts[1] || undefined };
        }
        if (item.includes(',')) {
          const parts = item.split(',').map(s => s.trim());
          return { imei1: parts[0], imei2: parts[1] || undefined };
        }
        return { imei1: item };
      });
    }
    return [];
  }, [editingProduct]);

  const isPhone = isPhoneCategory(category);
  const [imeiPairs, setImeiPairs] = useState<ImeiPair[]>(initialImeiPairs);
  const [newImei1Input, setNewImei1Input] = useState<string>('');
  const [newImei2Input, setNewImei2Input] = useState<string>('');
  const [imeiError, setImeiError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [sessionAddedItems, setSessionAddedItems] = useState<SessionAddedEntry[]>([]);
  const [lastAddedNotice, setLastAddedNotice] = useState<string | null>(null);
  const [copiedAddedLog, setCopiedAddedLog] = useState<boolean>(false);
  const formScrollRef = useRef<HTMLFormElement>(null);
  const loadedFromExistingRef = useRef<string | null>(null);
  const lastSyncedVariantIdRef = useRef<string | null>(null);
  const [isBoxScannerOpen, setIsBoxScannerOpen] = useState<boolean>(false);
  const [isFormulaCalculatorOpen, setIsFormulaCalculatorOpen] = useState<boolean>(false);
  const [autoCalcNotice, setAutoCalcNotice] = useState<string | null>(null);
  const [isModelDropdownOpen, setIsModelDropdownOpen] = useState<boolean>(false);

  // Odoo models.Constraint('UNIQUE(imei)') equivalent: scan all catalog products to prevent duplicate IMEIs
  const findGlobalDuplicateImei = (rawImei: string): Product | undefined => {
    const clean = String(rawImei || '').trim().replace(/\s+/g, '');
    if (!clean) return undefined;
    const excludeId = editingProduct?.id;
    const pool = products.length > 0 ? products : StorageService.getProducts();
    return pool.find(p => {
      if (!p || (excludeId && p.id === excludeId)) return false;
      const inPairs = Array.isArray(p.imeiPairs) && p.imeiPairs.some(
        pair => String(pair?.imei1 || '').trim() === clean || (pair?.imei2 && String(pair.imei2).trim() === clean)
      );
      if (inPairs) return true;
      const inList = Array.isArray(p.imeiList) && p.imeiList.some(im => String(im || '').trim() === clean);
      if (inList) return true;
      const inQuarantine = Array.isArray(p.quarantinedImeis) && p.quarantinedImeis.some(im => String(im || '').trim() === clean);
      return inQuarantine;
    });
  };
  const [includeGlobalCatalog, setIncludeGlobalCatalog] = useState<boolean>(() => {
    try {
      return localStorage.getItem('winmobile_include_global_catalog') === 'true';
    } catch {
      return false;
    }
  });

  const toggleGlobalCatalog = (checked: boolean) => {
    setIncludeGlobalCatalog(checked);
    try {
      localStorage.setItem('winmobile_include_global_catalog', checked ? 'true' : 'false');
    } catch {
      // ignore
    }
  };

  const modelInputRef = useRef<HTMLInputElement>(null);
  const modelDropdownRef = useRef<HTMLDivElement>(null);

  // Google Search Grounding Specs & Live Market Price State (Gemini with googleSearch tool)
  const [isSearchingGroundedSpecs, setIsSearchingGroundedSpecs] = useState<boolean>(false);
  const [searchSourceFocus, setSearchSourceFocus] = useState<'facebook_only' | 'all'>('facebook_only');
  const [groundedSpecsData, setGroundedSpecsData] = useState<{
    brand?: string;
    model?: string;
    officialName?: string;
    releaseYear?: string;
    dataObservationDate?: string;
    sourcePlatform?: string;
    display?: string;
    processor?: string;
    ramOptions?: string[];
    romOptions?: string[];
    colors?: string[];
    camera?: string;
    battery?: string;
    recommendedSellingPriceMmk?: number;
    marketPriceRangeMmk?: { min: number; max: number };
    priceSightings?: Array<{
      store: string;
      date: string;
      priceMmk: number;
      variant?: string;
      url?: string;
      sourceNote?: string;
      officialPageUrl?: string;
      facebookSearchUrl?: string;
      googleSearchUrl?: string;
      webSearchUrl?: string;
    }>;
    myanmarMarketSummary?: string;
  } | null>(null);
  const [groundedTokenUsage, setGroundedTokenUsage] = useState<{
    promptTokens: number;
    outputTokens: number;
    totalTokens: number;
    tokenCostUsd: number;
    searchGroundingCostUsd: number;
    estimatedTotalCostUsd: number;
    estimatedCostMmk: number;
  } | null>(null);
  const [groundedSources, setGroundedSources] = useState<Array<{ title: string; url: string }>>([]);
  const [groundedSearchQueries, setGroundedSearchQueries] = useState<string[]>([]);
  const [searchSpecsError, setSearchSpecsError] = useState<string | null>(null);
  const [isGroundedSpecsExpanded, setIsGroundedSpecsExpanded] = useState<boolean>(false);

  const handleSearchGoogleSpecs = async (customQuery?: string) => {
    const targetQuery = (customQuery || `${brand || ''} ${model || name || ''}`).trim();
    if (!targetQuery) {
      setSearchSpecsError('Please enter a Brand or Model name to research on Google.');
      return;
    }
    setIsSearchingGroundedSpecs(true);
    setSearchSpecsError(null);
    try {
      const res = await authenticatedFetch('/api/products/search-grounded-specs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          query: targetQuery, 
          brand, 
          model,
          sourceFocus: searchSourceFocus,
        }),
      });
      const data = await res.json();
      if (data.success && data.data) {
        setGroundedSpecsData(data.data);
        setGroundedSources(data.groundingMetadata?.sources || []);
        setGroundedSearchQueries(data.groundingMetadata?.searchQueries || []);
        if (data.tokenUsage) {
          setGroundedTokenUsage(data.tokenUsage);
        }
        setIsGroundedSpecsExpanded(true);
      } else {
        throw new Error(data.error || 'Failed to retrieve specs with Google Search Grounding.');
      }
    } catch (err: any) {
      setSearchSpecsError(err.message || 'Google Search Grounding failed.');
    } finally {
      setIsSearchingGroundedSpecs(false);
    }
  };

  const handleApplyGroundedSpecs = () => {
    if (!groundedSpecsData) return;
    if (groundedSpecsData.brand && !brand) setBrand(groundedSpecsData.brand);
    if (groundedSpecsData.model && !model) setModel(groundedSpecsData.model);
    if (groundedSpecsData.ramOptions && groundedSpecsData.ramOptions.length > 0 && ram === '-') {
      setRam(groundedSpecsData.ramOptions[0]);
    }
    if (groundedSpecsData.romOptions && groundedSpecsData.romOptions.length > 0) {
      setRom(groundedSpecsData.romOptions[0]);
    }
    if (groundedSpecsData.colors && groundedSpecsData.colors.length > 0) {
      setColor(groundedSpecsData.colors[0]);
    }
    if (groundedSpecsData.recommendedSellingPriceMmk && sellingPrice === 0) {
      setSellingPrice(groundedSpecsData.recommendedSellingPriceMmk);
    }
    // Build descriptive specs
    const parts: string[] = [];
    if (groundedSpecsData.officialName) parts.push(`📱 ${groundedSpecsData.officialName}`);
    if (groundedSpecsData.display) parts.push(`Display: ${groundedSpecsData.display}`);
    if (groundedSpecsData.processor) parts.push(`Processor: ${groundedSpecsData.processor}`);
    if (groundedSpecsData.camera) parts.push(`Camera: ${groundedSpecsData.camera}`);
    if (groundedSpecsData.battery) parts.push(`Battery: ${groundedSpecsData.battery}`);
    if (groundedSpecsData.myanmarMarketSummary) parts.push(`\nMarket Insight:\n${groundedSpecsData.myanmarMarketSummary}`);
    if (parts.length > 0) {
      setDescription(parts.join('\n'));
    }
  };

  const handleQuickCalculateFormula = () => {
    if (costPrice <= 0) {
      setAutoCalcNotice('Please enter a Cost Price first to calculate selling price');
      setTimeout(() => setAutoCalcNotice(null), 3000);
      return;
    }
    const config = loadFormulaConfig();
    const result = calculateSellingPriceFromFormula(costPrice, config, name || model);
    setSellingPrice(result.finalSellingPrice);
    setAutoCalcNotice(`Auto-set price: ${settings.currencySymbol}${result.finalSellingPrice.toLocaleString()} (Profit: +${settings.currencySymbol}${result.profit.toLocaleString()}, ${result.marginPercent}% margin)`);
    setTimeout(() => setAutoCalcNotice(null), 4000);
  };

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (
        modelDropdownRef.current &&
        !modelDropdownRef.current.contains(e.target as Node) &&
        modelInputRef.current &&
        !modelInputRef.current.contains(e.target as Node)
      ) {
        setIsModelDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Apply AI Box Scanner Specs
  const handleApplyBoxSpecs = (specs: ExtractedBoxSpecs) => {
    if (specs.brand) setBrand(specs.brand);
    
    if (specs.model) {
      const trimmedModel = specs.model.trim();
      const effectiveBrand = specs.brand || brand;
      const cleanModel = extractCleanModelName(trimmedModel, effectiveBrand) || trimmedModel;
      setName(cleanModel);
      setModel(cleanModel);
    }
    
    if (specs.color) setColor(specs.color);
    
    if (specs.ram && specs.ram !== '-') {
      const normRam = extractNormalizedRam(specs.ram) || specs.ram;
      setRam(normRam);
    }
    
    if (specs.rom) {
      const normRom = extractNormalizedRom(specs.rom) || specs.rom;
      setRom(normRom);
    }
    
    if (specs.barcode) {
      setBarcode(specs.barcode);
    }
    
    if (specs.imei1) {
      const clean1 = specs.imei1.trim().replace(/\s+/g, '');
      const clean2 = specs.imei2 ? specs.imei2.trim().replace(/\s+/g, '') : undefined;
      const globalDup1 = findGlobalDuplicateImei(clean1);
      const globalDup2 = clean2 ? findGlobalDuplicateImei(clean2) : undefined;
      if (globalDup1) {
        setImeiError(`Duplicate IMEI blocked: ${clean1} is already registered on "${globalDup1.name}" (${globalDup1.sku || 'Catalog'}).`);
      } else if (globalDup2) {
        setImeiError(`Duplicate IMEI 2 blocked: ${clean2} is already registered on "${globalDup2.name}" (${globalDup2.sku || 'Catalog'}).`);
      } else {
        setImeiError(null);
        const activeLocId = StorageService.getActiveLocationId();
        const activeLocName = StorageService.getLocations().find(l => l.id === activeLocId)?.name || 'Main Store';
        const newPair: ImeiPair = {
          imei1: clean1,
          imei2: clean2 || undefined,
          status: 'In Stock',
          locationId: activeLocId,
          locationName: activeLocName,
        };
        setImeiPairs((prev) => {
          const exists = prev.some((p) => p.imei1 === clean1 || (p.imei2 && p.imei2 === clean1));
          if (exists) return prev;
          const updated = [...prev, newPair];
          setStock(updated.length);
          return updated;
        });
      }
    }

    // Auto generate fresh structured variant SKU
    const nextBrand = specs.brand || brand;
    const nextModel = extractCleanModelName(specs.model || name, nextBrand) || specs.model || name;
    const freshSku = StorageService.generateUniqueSku(
      {
        category,
        subCategory,
        brand: nextBrand,
        model: nextModel,
        name: specs.model || name,
        childCategory,
        ram: specs.ram || ram,
        rom: specs.rom || rom,
        color: specs.color || color,
      },
      products.length > 0 ? products : undefined,
      editingProduct?.id
    );
    setIsSkuAutoSync(true);
    setSku(freshSku);
  };

  // Available Subcategories strictly for the selected category (Level 2)
  const availableSubCategories = useMemo(() => {
    const subSet = new Set<string>();

    // Registered products first
    products.forEach(p => {
      if (canonicalCategory(p.category) === category && p.subCategory && p.subCategory.trim()) {
        subSet.add(p.subCategory.trim());
      }
    });

    // Provide standard taxonomy options ONLY if user explicitly enabled global catalog suggestions
    if (includeGlobalCatalog) {
      const taxSubs = getSubCategoriesForCategory(category);
      taxSubs.forEach(s => subSet.add(s));
    }

    return Array.from(subSet).sort((a, b) => a.localeCompare(b));
  }, [category, products, includeGlobalCatalog]);

  // Available Child Categories / Variants for selected category & subcategory from registered products
  const availableChildCategories = useMemo(() => {
    const childSet = new Set<string>();
    const targetSub = subCategory.trim().toLowerCase();
    products.forEach(p => {
      if (canonicalCategory(p.category) === category) {
        const pSub = (p.subCategory || '').trim().toLowerCase();
        if (!targetSub || pSub === targetSub) {
          const val = p.childCategory || p.variant;
          if (val && val.trim()) {
            childSet.add(val.trim());
          }
        }
      }
    });
    return Array.from(childSet).sort((a, b) => a.localeCompare(b));
  }, [category, subCategory, products]);

  // Available Brands for current category, subcategory, and child category / variant
  const availableBrands = useMemo(() => {
    const brandSet = new Set<string>();
    const targetSub = subCategory.trim().toLowerCase();
    const targetChild = childCategory.trim().toLowerCase();

    // From products matching this category, optional subcategory, and optional childCategory
    products.forEach((p) => {
      if (canonicalCategory(p.category) === category) {
        const pSub = (p.subCategory || '').trim().toLowerCase();
        if (!targetSub || pSub === targetSub) {
          const pChild = (p.childCategory || p.variant || '').trim().toLowerCase();
          if (!targetChild || pChild === targetChild) {
            if (p.brand && p.brand.trim()) brandSet.add(p.brand.trim());
          }
        }
      }
    });

    // If no brands found for this specific child category yet, check across subcategory
    if (brandSet.size === 0 && targetChild) {
      products.forEach((p) => {
        if (canonicalCategory(p.category) === category) {
          const pSub = (p.subCategory || '').trim().toLowerCase();
          if (!targetSub || pSub === targetSub) {
            if (p.brand && p.brand.trim()) brandSet.add(p.brand.trim());
          }
        }
      });
    }

    // If no brands found for this specific subcategory, check across parent category in registered products
    if (brandSet.size === 0 && !includeGlobalCatalog) {
      products.forEach((p) => {
        if (canonicalCategory(p.category) === category && p.brand && p.brand.trim()) {
          brandSet.add(p.brand.trim());
        }
      });
    }

    // Only include pre-seeded taxonomy brands if user explicitly turned on global catalog
    if (includeGlobalCatalog) {
      const taxBrands = getBrandsForCategory(category, subCategory);
      taxBrands.forEach(b => brandSet.add(b));
      if (brandSet.size === 0) {
        getBrandsForCategory(category).forEach(b => brandSet.add(b));
      }
    }

    return Array.from(brandSet).sort((a, b) => a.localeCompare(b));
  }, [category, subCategory, childCategory, products, includeGlobalCatalog]);

  // Available Models strictly filtered by current category, subcategory, childCategory, and brand
  const availableModels = useMemo(() => {
    const modelSet = new Set<string>();
    const targetSub = subCategory.trim().toLowerCase();
    const targetChild = childCategory.trim().toLowerCase();
    const targetBrand = brand.trim().toLowerCase();

    // From registered products matching this category, subcategory, brand, and optional child category
    products.forEach((p) => {
      if (canonicalCategory(p.category) !== category) return;
      const pSub = (p.subCategory || '').trim().toLowerCase();
      if (targetSub && pSub !== targetSub) return;
      const pBrand = (p.brand || '').trim().toLowerCase();
      if (targetBrand && pBrand !== targetBrand) return;
      const pChild = (p.childCategory || p.variant || '').trim().toLowerCase();
      if (targetChild && pChild !== targetChild) return;

      const raw = (p.model && p.model.trim()) || (p.name && p.name.trim()) || '';
      if (raw) {
        const clean = extractCleanModelName(raw, brand || p.brand);
        if (clean) modelSet.add(clean);
      }
    });

    // Fallback to models within the SAME subcategory & brand if a childCategory has no models yet
    if (modelSet.size === 0 && targetChild) {
      products.forEach((p) => {
        if (canonicalCategory(p.category) !== category) return;
        const pSub = (p.subCategory || '').trim().toLowerCase();
        if (targetSub && pSub !== targetSub) return;
        const pBrand = (p.brand || '').trim().toLowerCase();
        if (targetBrand && pBrand !== targetBrand) return;

        const raw = (p.model && p.model.trim()) || (p.name && p.name.trim()) || '';
        if (raw) {
          const clean = extractCleanModelName(raw, brand || p.brand);
          if (clean) modelSet.add(clean);
        }
      });
    }

    // Only include pre-seeded taxonomy models if user explicitly turned on global catalog
    if (includeGlobalCatalog && brand) {
      const taxModels = getModelsForBrand(category, brand, subCategory);
      taxModels.forEach(m => {
        const clean = extractCleanModelName(m.name, brand);
        if (clean) modelSet.add(clean);
      });
      if (modelSet.size === 0 && !targetSub) {
        getModelsForBrand(category, brand).forEach(m => {
          const clean = extractCleanModelName(m.name, brand);
          if (clean) modelSet.add(clean);
        });
      }
    }

    return Array.from(modelSet).sort((a, b) => a.localeCompare(b));
  }, [category, brand, subCategory, childCategory, products, includeGlobalCatalog]);

  // Filtered model suggestions for the current search query
  const filteredModelSuggestions = useMemo(() => {
    if (!name || !name.trim()) {
      return availableModels;
    }
    const q = name.toLowerCase().trim();
    const cleanQ = extractCleanModelName(name, brand).toLowerCase().trim();

    return availableModels.filter(m => {
      const mLower = m.toLowerCase();
      return mLower.includes(q) || (cleanQ && mLower.includes(cleanQ));
    });
  }, [availableModels, name, brand]);

  // Available Colors strictly isolated to current category, subcategory, brand, and model
  const availableColors = useMemo(() => {
    const colorSet = new Set<string>();
    const targetSub = subCategory.trim().toLowerCase();

    // From registered products
    products.forEach((p) => {
      if (canonicalCategory(p.category) === category) {
        const pSub = (p.subCategory || '').trim().toLowerCase();
        if (targetSub && pSub !== targetSub) return;
        if (brand && p.brand && p.brand.toLowerCase() === brand.toLowerCase()) {
          const matchModel = (p.model || p.name || '').toLowerCase();
          const target = (model || name || '').toLowerCase();
          if (target && (matchModel.includes(target) || target.includes(matchModel))) {
            if (p.color && p.color.trim()) colorSet.add(p.color.trim());
          }
        }
      }
    });

    // Only include pre-seeded taxonomy colors if user explicitly turned on global catalog
    if (includeGlobalCatalog) {
      const taxColors = getColorsForModel(category, brand, model || name);
      taxColors.forEach(c => colorSet.add(c));
    }

    return Array.from(colorSet).sort((a, b) => a.localeCompare(b));
  }, [category, subCategory, brand, model, name, products, includeGlobalCatalog]);

  // Registered product names filtered strictly by category, subcategory, and brand
  const registeredProductNames = useMemo(() => {
    const nameSet = new Set<string>();
    const targetSub = subCategory.trim().toLowerCase();
    availableModels.forEach(m => nameSet.add(m));

    products.forEach((p) => {
      if (canonicalCategory(p.category) === category) {
        const pSub = (p.subCategory || '').trim().toLowerCase();
        if (targetSub && pSub !== targetSub) return;
        if (!brand || (p.brand && p.brand.toLowerCase() === brand.toLowerCase())) {
          if (p.name && p.name.trim()) nameSet.add(p.name.trim());
        }
      }
    });
    return Array.from(nameSet).sort((a, b) => a.localeCompare(b));
  }, [availableModels, products, category, subCategory, brand]);

  // Current Form Specifications for Variant Comparison
  const currentFormSpecs = useMemo(() => {
    const cleanModel = extractCleanModelName(model || name, brand);
    const trimmedBrand = brand.trim();
    const lowerClean = cleanModel.toLowerCase();
    const lowerBrand = trimmedBrand.toLowerCase();
    const fullProductName = !cleanModel
      ? ''
      : trimmedBrand && lowerClean !== lowerBrand && !lowerClean.startsWith(lowerBrand + ' ')
        ? `${trimmedBrand} ${cleanModel}`
        : cleanModel;

    return {
      name: fullProductName,
      brand,
      category,
      subCategory,
      childCategory: !isPhone && childCategory.trim() ? childCategory.trim() : undefined,
      variant: !isPhone && childCategory.trim() ? childCategory.trim() : undefined,
      condition: isPhone ? condition : 'brand_new',
      ram: isPhone ? ram : undefined,
      rom: isPhone ? rom : undefined,
      color: isPhone ? color : undefined,
    };
  }, [name, model, brand, category, subCategory, childCategory, condition, ram, rom, color, isPhone]);

  // Dynamic EXACT Variant Match in catalog
  const matchedExactVariant = useMemo(() => {
    if (editingProduct) return null;
    if (!currentFormSpecs.name || !currentFormSpecs.name.trim()) return null;
    return findExactVariantMatch(products, currentFormSpecs);
  }, [products, currentFormSpecs, editingProduct]);

  // Live Duplicate SKU & Barcode Detection (excludes current editing item or exact restock variant)
  const catalogProductPool = useMemo(
    () => (products.length > 0 ? products : StorageService.getProducts()),
    [products]
  );

  const excludeCodeOwnerId = editingProduct?.id || matchedExactVariant?.id;

  const duplicateSkuProduct = useMemo(() => {
    const dup = StorageService.findDuplicateSkuOrBarcode(sku, undefined, excludeCodeOwnerId, catalogProductPool);
    return dup?.field === 'sku' ? dup.product : null;
  }, [sku, excludeCodeOwnerId, catalogProductPool]);

  const duplicateBarcodeProduct = useMemo(() => {
    const dup = StorageService.findDuplicateSkuOrBarcode(undefined, barcode, excludeCodeOwnerId, catalogProductPool);
    return dup?.field === 'barcode' ? dup.product : null;
  }, [barcode, excludeCodeOwnerId, catalogProductPool]);

  const buildCurrentSkuSpecs = (overrides?: Partial<StructuredSkuSpecs>): StructuredSkuSpecs => {
    const effBrand = overrides?.brand !== undefined ? overrides.brand : brand;
    const rawMod = overrides?.model !== undefined ? overrides.model : (model || name);
    const cleanMod = extractCleanModelName(rawMod, effBrand) || rawMod;
    return {
      category,
      subCategory,
      brand: effBrand,
      model: cleanMod,
      name: overrides?.name !== undefined ? overrides.name : name,
      childCategory,
      color,
      ram,
      rom,
      ...overrides,
    };
  };

  // Live Auto-SKU Generation:
  // Generates structured "{SHORT_SUBCAT}-{BRAND}-{MODEL}-{CHILDCAT or COLOR}" automatically
  // as soon as item details (brand + model/name + subcategory/childCategory/color) are entered.
  useEffect(() => {
    if (editingProduct || matchedExactVariant || !isSkuAutoSync) return;
    const hasBrand = Boolean(brand.trim());
    const hasModel = Boolean((model || name).trim());

    if (!hasBrand || !hasModel) {
      if (sku) setSku('');
      return;
    }

    const generated = StorageService.generateUniqueSku(
      buildCurrentSkuSpecs(),
      catalogProductPool,
      excludeCodeOwnerId
    );
    if (generated && generated !== sku) {
      setSku(generated);
    }
  }, [
    editingProduct,
    matchedExactVariant,
    isSkuAutoSync,
    category,
    subCategory,
    brand,
    model,
    name,
    childCategory,
    color,
    ram,
    rom,
    catalogProductPool,
    excludeCodeOwnerId,
    sku,
  ]);

  // If user clicked an existing sister variant to clone it and then modified a spec (e.g. Color/RAM/ROM)
  // so it is now a NEW distinct variant, automatically replace the copied SKU/Barcode with fresh unique codes
  useEffect(() => {
    if (editingProduct || matchedExactVariant || !loadedFromExistingRef.current) return;
    const sourceProd = catalogProductPool.find(p => p.id === loadedFromExistingRef.current);
    if (!sourceProd) return;
    const sameSkuAsSource = sku.trim() && sourceProd.sku && sku.trim().toLowerCase() === sourceProd.sku.trim().toLowerCase();
    const sameBarcodeAsSource = barcode.trim() && sourceProd.barcode && barcode.trim().toLowerCase() === sourceProd.barcode.trim().toLowerCase();
    if (sameSkuAsSource) {
      setIsSkuAutoSync(true);
      setSku(
        StorageService.generateUniqueSku(
          buildCurrentSkuSpecs(),
          catalogProductPool
        )
      );
    }
    if (sameBarcodeAsSource) {
      setBarcode(StorageService.generateUniqueBarcode(catalogProductPool));
    }
    if (sameSkuAsSource || sameBarcodeAsSource) {
      loadedFromExistingRef.current = null;
    }
  }, [editingProduct, matchedExactVariant, catalogProductPool, sku, barcode, category, subCategory, brand, model, name, childCategory, ram, rom, color]);

  // When typing or changing fields causes the form to match an existing registered product,
  // sync its SKU/Barcode and pre-fill prices if still 0 so restocking doesn't overwrite with 0 or stale codes.
  useEffect(() => {
    if (editingProduct) return;
    if (!matchedExactVariant) {
      lastSyncedVariantIdRef.current = null;
      return;
    }
    if (lastSyncedVariantIdRef.current === matchedExactVariant.id) return;
    lastSyncedVariantIdRef.current = matchedExactVariant.id;
    loadedFromExistingRef.current = matchedExactVariant.id;

    setIsSkuAutoSync(false);
    if (matchedExactVariant.sku) setSku(matchedExactVariant.sku);
    if (matchedExactVariant.barcode) setBarcode(matchedExactVariant.barcode);
    if (costPrice === 0 && (matchedExactVariant.costPrice || 0) > 0) {
      setCostPrice(matchedExactVariant.costPrice);
    }
    if (sellingPrice === 0 && (matchedExactVariant.sellingPrice || 0) > 0) {
      setSellingPrice(matchedExactVariant.sellingPrice);
    }
  }, [editingProduct, matchedExactVariant, costPrice, sellingPrice]);

  const showSessionLogPanel = Boolean(keepOpenOnAdd && !editingProduct);

  const sessionTotalUnits = useMemo(
    () => sessionAddedItems.reduce((sum, item) => sum + (item.stockAdded || 0), 0),
    [sessionAddedItems]
  );

  const addedItemsTextBoxValue = useMemo(() => {
    if (sessionAddedItems.length === 0) return '';
    const currency = settings.currencySymbol || 'Ks';
    return sessionAddedItems
      .map((item, index) => {
        const tag = item.action === 'restocked' ? ' [RESTOCKED]' : '';
        const specLine = item.specs ? ` (${item.specs})` : '';
        return [
          `${index + 1}. ${item.name}${specLine}${tag}`,
          `   Qty: +${item.stockAdded} | Cost: ${item.costPrice.toLocaleString()} ${currency} | Sell: ${item.sellingPrice.toLocaleString()} ${currency}`,
          `   SKU: ${item.sku || '-'} | Barcode: ${item.barcode || '-'}`,
        ].join('\n');
      })
      .join('\n------------------------------------\n');
  }, [sessionAddedItems, settings.currencySymbol]);

  const handleCopyAddedItemsLog = () => {
    if (!addedItemsTextBoxValue) return;
    navigator.clipboard?.writeText(addedItemsTextBoxValue).catch(() => {});
    setCopiedAddedLog(true);
    setTimeout(() => setCopiedAddedLog(false), 2000);
  };

  const prepareFormForNextItem = (savedProduct: Product, stockAdded: number, action: 'new' | 'restocked') => {
    const specsParts: string[] = [];
    if (savedProduct.ram && savedProduct.ram !== '-') specsParts.push(savedProduct.ram);
    if (savedProduct.rom) specsParts.push(savedProduct.rom);
    if (savedProduct.color) specsParts.push(savedProduct.color);
    if (savedProduct.childCategory || savedProduct.variant) {
      specsParts.push(savedProduct.childCategory || savedProduct.variant || '');
    }

    const entry: SessionAddedEntry = {
      id: `${savedProduct.id}-${Date.now()}`,
      name: savedProduct.name,
      specs: specsParts.filter(Boolean).join(' • '),
      sku: savedProduct.sku || '',
      barcode: savedProduct.barcode || '',
      stockAdded,
      costPrice: Number(savedProduct.costPrice) || 0,
      sellingPrice: Number(savedProduct.sellingPrice) || 0,
      action,
      addedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    };

    setSessionAddedItems(prev => [...prev, entry]);
    setLastAddedNotice(
      `Saved "${savedProduct.name}" (+${stockAdded} unit${stockAdded === 1 ? '' : 's'}) — ready for next item.`
    );

    const nextPool = [...catalogProductPool, savedProduct];
    loadedFromExistingRef.current = null;
    lastSyncedVariantIdRef.current = null;
    setName('');
    setModel('');
    setChildCategory('');
    setCostPrice(0);
    setSellingPrice(0);
    setStock(1);
    setImeiPairs([]);
    setNewImei1Input('');
    setNewImei2Input('');
    setDescription('');
    setImageUrl(undefined);
    setIsGiftItem(false);
    setFocType('supplier_bonus');
    setBatteryHealth(100);
    setFormError(null);
    setImeiError(null);
    setIsSkuAutoSync(true);
    setSku('');
    setBarcode(StorageService.generateUniqueBarcode(nextPool));

    requestAnimationFrame(() => {
      formScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    });
  };

  // Reset all item-specific fields (pricing, stock, SKU, barcode, specs, IMEIs, photo, description)
  const resetItemDetails = (pool: Product[] = catalogProductPool) => {
    loadedFromExistingRef.current = null;
    lastSyncedVariantIdRef.current = null;
    setCostPrice(0);
    setSellingPrice(0);
    setStock(1);
    setMinStockAlert(0);
    setWarrantyMonths(12);
    setDescription('');
    setImageUrl(undefined);
    setIsGiftItem(false);
    setFocType('supplier_bonus');
    setImeiPairs([]);
    setNewImei1Input('');
    setNewImei2Input('');
    setBatteryHealth(100);
    setRam('-');
    setRom('128GB');
    setColor('Black');
    setCondition('brand_new');
    setFormError(null);
    setImeiError(null);
    setIsSkuAutoSync(true);
    setSku('');
    setBarcode(StorageService.generateUniqueBarcode(pool));
  };

  // Other Sister Variants sharing the same model title/brand (scoped to selected category & subcategory)
  const sisterVariants = useMemo(() => {
    const cleanModel = extractCleanModelName(model || name, brand);
    if (!cleanModel) return [];
    const trimmedBrand = brand.trim();
    const lowerClean = cleanModel.toLowerCase();
    const lowerBrand = trimmedBrand.toLowerCase();
    const fullProductName =
      trimmedBrand && lowerClean !== lowerBrand && !lowerClean.startsWith(lowerBrand + ' ')
        ? `${trimmedBrand} ${cleanModel}`
        : cleanModel;

    const targetNormSub = normalizeVariantText(subCategory);
    return findSisterVariants(products, fullProductName, brand, editingProduct?.id).filter((p) => {
      if (canonicalCategory(p.category) !== category) return false;
      if (targetNormSub && normalizeVariantText(p.subCategory) !== targetNormSub) return false;
      return true;
    });
  }, [products, name, model, brand, category, subCategory, editingProduct]);

  // Category Change Handler: resets fields when switching to another category
  const handleCategoryChange = (newCat: ProductCategory) => {
    setCategory(newCat);
    setSubCategory('');
    setChildCategory('');
    setBrand('');
    setModel('');
    setName('');
    setColor('');
    if (!editingProduct) {
      resetItemDetails();
    }
  };

  // Subcategory Change Handler (create-able and search-able text box)
  const handleSubCategoryChange = (newSub: string) => {
    const prevSub = subCategory;
    setSubCategory(newSub);
    if (newSub !== prevSub || !newSub.trim()) {
      setChildCategory('');
      setBrand('');
      setModel('');
      setName('');
      if (!editingProduct && (!newSub.trim() || loadedFromExistingRef.current || matchedExactVariant)) {
        resetItemDetails();
      }
    }
  };

  // Child Category / Variant Change Handler
  const handleChildCategoryChange = (newChild: string) => {
    const prevChild = childCategory;
    setChildCategory(newChild);
    if (newChild !== prevChild || !newChild.trim()) {
      setBrand('');
      setModel('');
      setName('');
      if (!editingProduct && (!newChild.trim() || loadedFromExistingRef.current || matchedExactVariant)) {
        resetItemDetails();
      }
    }
  };

  // Brand Change Handler (create-able and search-able text box)
  const handleBrandChange = (newBrand: string) => {
    const prevBrand = brand;
    setBrand(newBrand);
    if (newBrand !== prevBrand || !newBrand.trim()) {
      setModel('');
      setName('');
      if (!editingProduct && (!newBrand.trim() || loadedFromExistingRef.current || matchedExactVariant)) {
        resetItemDetails();
      }
    } else {
      if (newBrand.trim() && name.trim()) {
        const cleaned = extractCleanModelName(name, newBrand);
        if (cleaned !== name) {
          setName(cleaned);
          setModel(cleaned);
        }
      }
    }
  };

  // Handler: Level 4 Model Select
  const handleModelSelect = (selectedModelName: string) => {
    const cleanModel = extractCleanModelName(selectedModelName, brand) || selectedModelName.trim();
    const targetNormModel = normalizeVariantText(cleanModel);
    const targetNormBrand = normalizeVariantText(brand);
    const targetNormSub = normalizeVariantText(subCategory);
    const targetNormChild = normalizeVariantText(childCategory);

    // Find matching existing inventory items for this model in the selected category & subcategory
    if (!editingProduct) {
      const modelCandidates = products.filter((p) => {
        if (canonicalCategory(p.category) !== category) return false;
        if (targetNormSub && normalizeVariantText(p.subCategory) !== targetNormSub) return false;
        const pBrand = normalizeVariantText(p.brand);
        if (targetNormBrand && pBrand !== targetNormBrand) return false;
        const pClean = extractCleanModelName(p.model || p.name, brand || p.brand);
        return normalizeVariantText(pClean) === targetNormModel;
      });

      let narrowed = modelCandidates;
      if (!isPhone && targetNormChild) {
        const childMatches = narrowed.filter(
          (p) => normalizeVariantText(p.childCategory || p.variant) === targetNormChild
        );
        if (childMatches.length > 0) narrowed = childMatches;
      }

      if (narrowed.length === 1) {
        handleSelectSisterVariant(narrowed[0]);
        return;
      }

      if (modelCandidates.length > 0 && !targetNormBrand) {
        const uniqueBrands = Array.from(
          new Set(modelCandidates.map((p) => p.brand?.trim()).filter(Boolean))
        );
        if (uniqueBrands.length === 1) {
          setBrand(uniqueBrands[0]!);
        }
      }
    }

    setModel(cleanModel);
    setName(cleanModel);

    // Auto-select or suggest first color variant if available
    const colors = getColorsForModel(category, brand, cleanModel);
    if (colors.length > 0 && (!color || color === 'Black')) {
      setColor(colors[0]);
    }
  };

  // Handle typing product name
  const handleNameChange = (val: string) => {
    let cleanVal = val;
    const trimmed = val.trim();

    // If a brand is already selected, and user types or pastes with brand prefix (e.g. "Redmi A7pro" under Redmi)
    if (brand && trimmed) {
      const brandPrefix = brand.trim().toLowerCase() + ' ';
      if (trimmed.toLowerCase().startsWith(brandPrefix)) {
        cleanVal = trimmed.slice(brandPrefix.length);
      }
    }

    setName(cleanVal);
    setModel(cleanVal);
    if (editingProduct) return;

    if (!trimmed) {
      resetItemDetails();
      return;
    }

    // Auto-detect brand from name prefix strictly within available brands for this category
    const detectedBrand = availableBrands.find(
      (b) =>
        trimmed.toLowerCase().startsWith(b.toLowerCase() + ' ') ||
        trimmed.toLowerCase() === b.toLowerCase()
    );
    if (detectedBrand && !brand) {
      setBrand(detectedBrand);
      const remainder = trimmed.slice(detectedBrand.length).trim();
      if (remainder) {
        setName(remainder);
        setModel(remainder);
      }
    } else if (
      category === 'brand_new_phones' || category === 'pre_owned_phones'
    ) {
      if (
        trimmed.toLowerCase().startsWith('iphone') ||
        trimmed.toLowerCase().startsWith('ipad') ||
        trimmed.toLowerCase().startsWith('macbook') ||
        trimmed.toLowerCase().startsWith('airpods')
      ) {
        setBrand('Apple');
      }
    }

    // Check if there is an exact single matching registered product in this category
    const nameMatches = products.filter(
      p => canonicalCategory(p.category) === category && p.name.toLowerCase() === trimmed.toLowerCase()
    );
    if (nameMatches.length === 1 && !brand) {
      const match = nameMatches[0];
      setBrand(match.brand || '');
    }
  };

  // Populate form with an existing registered variant (for restocking or cloning)
  const handleSelectSisterVariant = (v: Product) => {
    loadedFromExistingRef.current = v.id;
    lastSyncedVariantIdRef.current = v.id;
    const targetBrand = v.brand || '';
    const cleanModel = extractCleanModelName(v.model || v.name, targetBrand) || v.name;
    const isVariantPhone = isPhoneCategory(v.category);
    setName(cleanModel);
    setModel(cleanModel);
    setBrand(targetBrand);
    setCategory(canonicalCategory(v.category));
    setSubCategory(v.subCategory || '');
    setChildCategory(v.childCategory || v.variant || '');
    setCondition(v.condition || 'brand_new');
    if (v.ram) setRam(v.ram);
    if (v.rom) setRom(v.rom);
    if (v.color) setColor(v.color);
    if (v.batteryHealth) setBatteryHealth(v.batteryHealth);
    setCostPrice(v.costPrice || 0);
    setSellingPrice(v.sellingPrice || 0);
    setWarrantyMonths(v.warrantyMonths !== undefined ? v.warrantyMonths : 12);
    setMinStockAlert(v.minStockAlert !== undefined ? v.minStockAlert : 0);
    setDescription(v.description || '');
    setImageUrl(v.imageUrl);
    setIsGiftItem(Boolean(v.isGiftItem));
    setFocType(v.focType || 'supplier_bonus');
    setIsSkuAutoSync(false);
    setSku(v.sku);
    setBarcode(v.barcode);
    setFormError(null);
    setImeiError(null);
    if (isVariantPhone && v.imeiPairs && v.imeiPairs.length > 0) {
      setImeiPairs(v.imeiPairs);
      setStock(v.imeiPairs.length);
    } else {
      setImeiPairs([]);
      setStock(1);
    }
  };

  const handleClearToNewItem = () => {
    setName('');
    setModel('');
    setBrand('');
    setSubCategory('');
    setChildCategory('');
    resetItemDetails();
  };

  const handleGenerateFreshVariantSku = () => {
    const fresh = StorageService.generateUniqueSku(
      buildCurrentSkuSpecs(),
      catalogProductPool,
      excludeCodeOwnerId
    );
    setIsSkuAutoSync(true);
    setSku(fresh);
    setBarcode(StorageService.generateUniqueBarcode(catalogProductPool));
    setFormError(null);
  };

  const handleAddImeiPair = () => {
    const clean1 = newImei1Input.trim().replace(/\s+/g, '');
    const clean2 = newImei2Input.trim() ? newImei2Input.trim().replace(/\s+/g, '') : undefined;

    if (!clean1) return;

    if (dualImei && clean2 && clean1 === clean2) {
      setImeiError('IMEI 1 and IMEI 2 cannot be identical.');
      return;
    }

    // Check if IMEI 1 or IMEI 2 is already in this form's list
    const isDuplicateLocal1 = imeiPairs.some(p => p.imei1 === clean1 || (p.imei2 && p.imei2 === clean1));
    if (isDuplicateLocal1) {
      setImeiError(`IMEI ${clean1} is already in this product's serial list.`);
      return;
    }
    if (dualImei && clean2) {
      const isDuplicateLocal2 = imeiPairs.some(p => p.imei1 === clean2 || (p.imei2 && p.imei2 === clean2));
      if (isDuplicateLocal2) {
        setImeiError(`IMEI 2 (${clean2}) is already in this product's serial list.`);
        return;
      }
    }

    // Global Catalog IMEI uniqueness check (across all existing products)
    const globalDup1 = findGlobalDuplicateImei(clean1);
    if (globalDup1) {
      setImeiError(`Duplicate IMEI blocked: ${clean1} is already registered on "${globalDup1.name}" (${globalDup1.sku || 'Existing Product'}).`);
      return;
    }
    if (dualImei && clean2) {
      const globalDup2 = findGlobalDuplicateImei(clean2);
      if (globalDup2) {
        setImeiError(`Duplicate IMEI 2 blocked: ${clean2} is already registered on "${globalDup2.name}" (${globalDup2.sku || 'Existing Product'}).`);
        return;
      }
    }

    setImeiError(null);
    const activeLocId = StorageService.getActiveLocationId();
    const activeLocName = StorageService.getLocations().find(l => l.id === activeLocId)?.name || 'Main Store';
    const newPair: ImeiPair = {
      imei1: clean1,
      imei2: dualImei ? clean2 : undefined,
      status: 'In Stock',
      costPrice: costPrice > 0 ? costPrice : undefined,
      sellingPrice: sellingPrice > 0 ? sellingPrice : undefined,
      receivedDate: new Date().toISOString(),
      locationId: activeLocId,
      locationName: activeLocName,
    };

    const updated = [...imeiPairs, newPair];
    setImeiPairs(updated);
    setStock(updated.length);
    setNewImei1Input('');
    setNewImei2Input('');
  };

  const handleRemoveImeiPair = (index: number) => {
    const updated = imeiPairs.filter((_, i) => i !== index);
    setImeiPairs(updated);
    setStock(updated.length);
  };

  const handleGenerateRandomImeis = () => {
    const prefix = brand.toLowerCase().includes('apple') ? '35' : '86';
    let digits1 = prefix;
    for (let i = 0; i < 13; i++) {
      digits1 += Math.floor(Math.random() * 10);
    }
    setNewImei1Input(digits1);

    if (dualImei) {
      let digits2 = prefix;
      for (let i = 0; i < 13; i++) {
        digits2 += Math.floor(Math.random() * 10);
      }
      setNewImei2Input(digits2);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!name || !name.trim()) {
      setFormError('Please provide a valid product name.');
      return;
    }

    const trimmedSku = sku.trim();
    const trimmedBarcode = barcode.trim();

    if (duplicateBarcodeProduct) {
      setFormError(
        `Blocked: Barcode "${trimmedBarcode}" is already used by "${duplicateBarcodeProduct.name}"${duplicateBarcodeProduct.sku ? ` (SKU: ${duplicateBarcodeProduct.sku})` : ''}.`
      );
      return;
    }

    if (duplicateSkuProduct) {
      setFormError(
        `Blocked: SKU "${trimmedSku}" is already used by "${duplicateSkuProduct.name}"${duplicateSkuProduct.barcode ? ` (Barcode: ${duplicateSkuProduct.barcode})` : ''}.`
      );
      return;
    }

    const cleanModel = extractCleanModelName(model || name, brand);
    const trimmedBrand = brand.trim();
    const lowerClean = cleanModel.toLowerCase();
    const lowerBrand = trimmedBrand.toLowerCase();
    const fullProductName = !cleanModel
      ? name.trim()
      : trimmedBrand && lowerClean !== lowerBrand && !lowerClean.startsWith(lowerBrand + ' ')
        ? `${trimmedBrand} ${cleanModel}`
        : cleanModel;

    const formattedStorage = isPhone
      ? (ram && ram !== '-' ? `${ram} / ${rom}` : rom)
      : undefined;

    // Compile flattened IMEI list for search & legacy backward-compatibility
    const flattenedImeis: string[] = [];
    imeiPairs.forEach(p => {
      if (p.imei1) flattenedImeis.push(p.imei1);
      if (p.imei2) flattenedImeis.push(p.imei2);
    });

    // Final Global IMEI uniqueness guard on submit
    if (isPhone && flattenedImeis.length > 0) {
      for (const im of flattenedImeis) {
        const dup = findGlobalDuplicateImei(im);
        if (dup && dup.id !== matchedExactVariant?.id) {
          setImeiError(`Cannot save: IMEI ${im} is already registered on "${dup.name}" (${dup.sku || 'Catalog'}).`);
          return;
        }
      }
    }

    const finalMinStockAlert = typeof minStockAlert === 'number'
      ? Math.max(0, minStockAlert)
      : (minStockAlert === '' ? 0 : Math.max(0, parseInt(String(minStockAlert), 10) || 0));

    // 1. If explicit edit mode on an existing product row
    // Odoo rule: catalog edit preserves live stock & serialized IMEIs (use Adjust Stock / Purchase Receive for stock changes)
    if (editingProduct) {
      const updatedProduct: Product = {
        ...editingProduct,
        name: fullProductName,
        brand: trimmedBrand,
        model: cleanModel || name,
        category,
        subCategory: subCategory.trim() || undefined,
        childCategory: !isPhone && childCategory.trim() ? childCategory.trim() : undefined,
        variant: !isPhone && childCategory.trim() ? childCategory.trim() : undefined,
        condition: isPhone ? condition : 'brand_new',
        sku:
          trimmedSku ||
          StorageService.generateUniqueSku(
            buildCurrentSkuSpecs({ brand: trimmedBrand, model: cleanModel || name, name: fullProductName }),
            catalogProductPool,
            editingProduct.id
          ),
        barcode: trimmedBarcode,
        costPrice,
        sellingPrice,
        stock: editingProduct.stock,
        minStockAlert: finalMinStockAlert,
        ram: isPhone ? ram : undefined,
        rom: isPhone ? rom : undefined,
        storage: formattedStorage,
        color: isPhone ? color : undefined,
        batteryHealth: category === 'used_phones' ? batteryHealth : undefined,
        imeiList: editingProduct.imeiList,
        imeiPairs: editingProduct.imeiPairs,
        dualImei: isPhone ? dualImei : undefined,
        warrantyMonths,
        description,
        imageUrl,
        isGiftItem: isGiftItem || undefined,
        focType: isGiftItem ? focType : undefined,
      };
      onSave(updatedProduct);
      return;
    }

    // 2. If an EXACT variant match already exists in inventory (same brand, title, RAM, ROM, Color, Condition)
    if (matchedExactVariant) {
      const mergedPairs = [...(matchedExactVariant.imeiPairs || [])];
      imeiPairs.forEach(p => {
        if (!mergedPairs.some(ep => ep.imei1 === p.imei1)) {
          mergedPairs.push(p);
        }
      });
      const mergedFlatSet = new Set(matchedExactVariant.imeiList || []);
      flattenedImeis.forEach(im => mergedFlatSet.add(im));

      const updatedVariant: Product = {
        ...matchedExactVariant,
        name: fullProductName,
        brand: trimmedBrand,
        model: cleanModel || name,
        costPrice: costPrice !== undefined && costPrice !== null && !isNaN(costPrice) ? costPrice : matchedExactVariant.costPrice,
        sellingPrice: sellingPrice !== undefined && sellingPrice !== null && !isNaN(sellingPrice) ? sellingPrice : matchedExactVariant.sellingPrice,
        stock: isPhone && mergedPairs.length > 0 ? mergedPairs.length : matchedExactVariant.stock + stock,
        minStockAlert: finalMinStockAlert,
        imeiPairs: isPhone ? mergedPairs : undefined,
        imeiList: isPhone ? Array.from(mergedFlatSet) : undefined,
        imageUrl: imageUrl || matchedExactVariant.imageUrl,
        isGiftItem: isGiftItem || matchedExactVariant.isGiftItem,
        focType: isGiftItem ? focType : matchedExactVariant.focType,
        lastRestockedAt: new Date().toISOString(),
      };
      onSave(updatedVariant);
      if (showSessionLogPanel) {
        const addedQty = isPhone && imeiPairs.length > 0 ? imeiPairs.length : stock;
        prepareFormForNextItem(updatedVariant, addedQty, 'restocked');
      }
      return;
    }

    // 3. Otherwise, create a DISTINCT new product variant record
    const addedStockCount = isPhone && imeiPairs.length > 0 ? imeiPairs.length : stock;
    const newVariant: Product = {
      id: `prod-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
      name: fullProductName,
      brand: trimmedBrand,
      model: cleanModel || name,
      category,
      subCategory: subCategory.trim() || undefined,
      childCategory: !isPhone && childCategory.trim() ? childCategory.trim() : undefined,
      variant: !isPhone && childCategory.trim() ? childCategory.trim() : undefined,
      condition: isPhone ? condition : 'brand_new',
      sku:
        trimmedSku ||
        StorageService.generateUniqueSku(
          buildCurrentSkuSpecs({ brand: trimmedBrand, model: cleanModel || name, name: fullProductName }),
          catalogProductPool
        ),
      barcode: trimmedBarcode || StorageService.generateUniqueBarcode(catalogProductPool),
      costPrice,
      sellingPrice,
      stock: addedStockCount,
      minStockAlert: finalMinStockAlert,
      ram: isPhone ? ram : undefined,
      rom: isPhone ? rom : undefined,
      storage: formattedStorage,
      color: isPhone ? color : undefined,
      batteryHealth: category === 'used_phones' ? batteryHealth : undefined,
      imeiList: isPhone ? flattenedImeis : undefined,
      imeiPairs: isPhone ? imeiPairs : undefined,
      dualImei: isPhone ? dualImei : undefined,
      warrantyMonths,
      description,
      imageUrl,
      isGiftItem: isGiftItem || undefined,
      focType: isGiftItem ? focType : undefined,
      lastRestockedAt: new Date().toISOString(),
    };

    onSave(newVariant);
    if (showSessionLogPanel) {
      prepareFormForNextItem(newVariant, addedStockCount, 'new');
    }
  };

  return (
    <div id="new-product-modal-overlay" className={`fixed inset-0 ${zIndexClass} flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 overflow-y-auto animate-modal-backdrop`}>
      <div className={`bg-white rounded-2xl shadow-2xl ${showSessionLogPanel ? 'max-w-5xl' : 'max-w-3xl'} w-full max-h-[92vh] flex flex-col overflow-hidden border border-slate-200 animate-modal-content`}>
        
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-100 text-indigo-700 flex items-center justify-center">
              <Package className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg font-bold text-slate-900">
                  {modalTitle || (editingProduct ? 'Edit Inventory Item' : 'Add New Inventory Item / Variant')}
                </h2>
                {showSessionLogPanel && sessionAddedItems.length > 0 && (
                  <span className="px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-800 border border-emerald-200 text-[11px] font-bold">
                    {sessionAddedItems.length} Added ({sessionTotalUnits} units)
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500">
                {modalSubtitle || (showSessionLogPanel
                  ? 'Window stays open after saving so you can add multiple items continuously'
                  : 'Track distinct RAM/ROM variants, IMEI serials, and margins')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-200/60 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body Content (Form + Optional Live Added Items Text Box Panel) */}
        <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
        <form ref={formScrollRef} onSubmit={handleSubmit} autoComplete="off" className="flex-1 overflow-y-auto p-6 space-y-5">
          
          {/* AI Box & IMEI Scanner Action Banner */}
          <div className="p-3.5 bg-gradient-to-r from-indigo-50 via-blue-50 to-slate-50 border border-indigo-200/80 rounded-2xl flex flex-wrap items-center justify-between gap-3 shadow-2xs">
            <div className="flex items-center gap-3 min-w-0 flex-1">
              <div className="p-2.5 bg-indigo-600 text-white rounded-xl shadow-xs shrink-0">
                <Camera className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h4 className="text-xs font-bold text-slate-900">AI Phone Box & IMEI Scanner</h4>
                  <span className="px-1.5 py-0.5 bg-indigo-100 text-indigo-700 text-[10px] font-bold rounded">
                    Gemini Vision
                  </span>
                </div>
                <p className="text-[11px] text-slate-600">
                  Take a photo of the retail box sticker to auto-extract Model, Color, RAM, ROM & 15-digit IMEIs.
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setIsBoxScannerOpen(true)}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl shadow-sm hover:shadow-md flex items-center gap-1.5 transition-all cursor-pointer shrink-0"
            >
              <Camera className="w-4 h-4" />
              <span>Scan Box Photo</span>
            </button>
          </div>

          {/* GOOGLE SEARCH GROUNDED SPECS & LIVE MARKET PRICE */}
          <div className="p-4 bg-gradient-to-r from-sky-50/90 via-blue-50/60 to-indigo-50/40 border border-sky-200/90 rounded-2xl shadow-2xs space-y-3">
            <div className="flex flex-col gap-3">
              {/* Top: Title & Description */}
              <div className="flex items-start gap-3">
                <div className="p-2.5 bg-blue-600 text-white rounded-xl shadow-xs shrink-0">
                  <Globe className="w-5 h-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h4 className="text-xs font-bold text-slate-900">Google Search Grounded Specs & Live Market Price</h4>
                    <span className="px-2 py-0.5 bg-blue-100 text-blue-700 text-[10px] font-bold rounded-full inline-flex items-center gap-1">
                      <Sparkles className="w-3 h-3 shrink-0" />
                      {GEMINI_TEXT_DEFAULT} • googleSearch
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600 mt-0.5 leading-relaxed">
                    Look up verified technical specifications, factory colors, RAM/ROM configs, and live Myanmar street prices directly from Google.
                  </p>
                </div>
              </div>

              {/* Bottom: Source Toggle & Search Button */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-sky-200/70">
                {/* Source Focus Toggle: Facebook Only vs All Web */}
                <div className="inline-flex items-center p-0.5 bg-white border border-blue-200 rounded-xl text-[11px] font-bold shadow-2xs">
                  <button
                    type="button"
                    onClick={() => setSearchSourceFocus('facebook_only')}
                    className={`px-2.5 py-1.5 rounded-lg transition-all cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
                      searchSourceFocus === 'facebook_only'
                        ? 'bg-blue-600 text-white shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
                    }`}
                    title="Narrow down Google search strictly to official Facebook page posts of Myanmar mobile retailers (Anycall Mobile, Linn IT, INNWA IT, etc.)"
                  >
                    <Facebook className={`w-3.5 h-3.5 ${searchSourceFocus === 'facebook_only' ? 'text-blue-100' : 'text-blue-600'}`} />
                    <span>Facebook Posts Only</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSearchSourceFocus('all')}
                    className={`px-2.5 py-1.5 rounded-lg transition-all cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
                      searchSourceFocus === 'all'
                        ? 'bg-blue-600 text-white shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
                    }`}
                    title="Search across all web sources including GSMArena and global portals"
                  >
                    <Globe className="w-3.5 h-3.5" />
                    <span>All Web</span>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => handleSearchGoogleSpecs()}
                  disabled={isSearchingGroundedSpecs}
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:bg-blue-400 text-white text-xs font-bold rounded-xl shadow-xs hover:shadow-md flex items-center gap-1.5 transition-all cursor-pointer whitespace-nowrap"
                >
                  {isSearchingGroundedSpecs ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      <span>{searchSourceFocus === 'facebook_only' ? 'Searching Facebook...' : 'Researching Google...'}</span>
                    </>
                  ) : (
                    <>
                      {searchSourceFocus === 'facebook_only' ? <Facebook className="w-4 h-4" /> : <Globe className="w-4 h-4" />}
                      <span>{searchSourceFocus === 'facebook_only' ? 'Search Facebook Prices' : 'Search Google Specs'}</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {searchSpecsError && (
              <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-700 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{searchSpecsError}</span>
              </div>
            )}

            {/* Grounded Specs Results Card */}
            {groundedSpecsData && isGroundedSpecsExpanded && (
              <div className="p-3.5 bg-white border border-blue-200 rounded-xl shadow-xs space-y-3 animate-in fade-in duration-200">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-slate-100">
                  <div>
                    <h5 className="text-xs font-bold text-slate-900 flex items-center gap-1.5 flex-wrap">
                      <span>{groundedSpecsData.officialName || `${groundedSpecsData.brand} ${groundedSpecsData.model}`}</span>
                      {groundedSpecsData.releaseYear && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-semibold">
                          {groundedSpecsData.releaseYear}
                        </span>
                      )}
                      {groundedSpecsData.sourcePlatform && (
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 font-bold flex items-center gap-1 border border-blue-200">
                          {groundedSpecsData.sourcePlatform.includes('Facebook') ? <Facebook className="w-2.5 h-2.5 text-blue-600" /> : <Globe className="w-2.5 h-2.5 text-blue-600" />}
                          <span>{groundedSpecsData.sourcePlatform}</span>
                        </span>
                      )}
                    </h5>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      Verified via Google Search Grounding • Click any badge below to instantly apply to form
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={handleApplyGroundedSpecs}
                    className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-lg shadow-xs flex items-center gap-1.5 transition-colors cursor-pointer shrink-0"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>Auto-Fill Form with Grounded Data</span>
                  </button>
                </div>

                {/* Specs Grid */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 text-xs">
                  {groundedSpecsData.processor && (
                    <div className="p-2 bg-slate-50 border border-slate-200 rounded-lg">
                      <span className="text-[10px] font-bold text-slate-400 block uppercase">Processor / Chipset</span>
                      <span className="font-semibold text-slate-800 text-[11px]">{groundedSpecsData.processor}</span>
                    </div>
                  )}
                  {groundedSpecsData.display && (
                    <div className="p-2 bg-slate-50 border border-slate-200 rounded-lg">
                      <span className="text-[10px] font-bold text-slate-400 block uppercase">Display</span>
                      <span className="font-semibold text-slate-800 text-[11px]">{groundedSpecsData.display}</span>
                    </div>
                  )}
                  {groundedSpecsData.camera && (
                    <div className="p-2 bg-slate-50 border border-slate-200 rounded-lg">
                      <span className="text-[10px] font-bold text-slate-400 block uppercase">Camera Setup</span>
                      <span className="font-semibold text-slate-800 text-[11px]">{groundedSpecsData.camera}</span>
                    </div>
                  )}
                  {groundedSpecsData.battery && (
                    <div className="p-2 bg-slate-50 border border-slate-200 rounded-lg">
                      <span className="text-[10px] font-bold text-slate-400 block uppercase">Battery &amp; Charging</span>
                      <span className="font-semibold text-slate-800 text-[11px]">{groundedSpecsData.battery}</span>
                    </div>
                  )}
                </div>

                {/* RAM, ROM & Color Quick Selectors */}
                <div className="space-y-2 pt-1">
                  {/* RAM Options */}
                  {groundedSpecsData.ramOptions && groundedSpecsData.ramOptions.length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap text-xs">
                      <span className="text-[11px] font-bold text-slate-500">Official RAM:</span>
                      {groundedSpecsData.ramOptions.map((r, rIdx) => (
                        <button
                          key={rIdx}
                          type="button"
                          onClick={() => setRam(r)}
                          className={`px-2 py-0.5 rounded-md text-[11px] font-bold transition-all cursor-pointer ${
                            ram === r
                              ? 'bg-blue-600 text-white shadow-xs'
                              : 'bg-slate-100 hover:bg-blue-50 text-slate-700 hover:text-blue-700 border border-slate-200'
                          }`}
                        >
                          {r}
                        </button>
                      ))}
                    </div>
                  )}

                  {/* ROM Storage Options */}
                  {groundedSpecsData.romOptions && groundedSpecsData.romOptions.length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap text-xs">
                      <span className="text-[11px] font-bold text-slate-500">Official Storage:</span>
                      {groundedSpecsData.romOptions.map((ro, roIdx) => (
                        <button
                          key={roIdx}
                          type="button"
                          onClick={() => setRom(ro)}
                          className={`px-2 py-0.5 rounded-md text-[11px] font-bold transition-all cursor-pointer ${
                            rom === ro
                              ? 'bg-indigo-600 text-white shadow-xs'
                              : 'bg-slate-100 hover:bg-indigo-50 text-slate-700 hover:text-indigo-700 border border-slate-200'
                          }`}
                        >
                          {ro}
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Colorway Options */}
                  {groundedSpecsData.colors && groundedSpecsData.colors.length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap text-xs">
                      <span className="text-[11px] font-bold text-slate-500">Factory Colors:</span>
                      {groundedSpecsData.colors.map((c, cIdx) => (
                        <button
                          key={cIdx}
                          type="button"
                          onClick={() => setColor(c)}
                          className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold transition-all cursor-pointer ${
                            color.toLowerCase() === c.toLowerCase()
                              ? 'bg-slate-900 text-white shadow-xs ring-2 ring-blue-500'
                              : 'bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200'
                          }`}
                        >
                          {c}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Recommended Myanmar Market Price */}
                {groundedSpecsData.recommendedSellingPriceMmk && (
                  <div className="p-3 bg-gradient-to-r from-emerald-50 to-teal-50 border border-emerald-200 rounded-xl space-y-2">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2 flex-wrap mb-1">
                          <span className="text-[10px] font-bold text-emerald-800 uppercase tracking-wide">
                            Live Myanmar Market Retail Benchmark
                          </span>
                          {groundedSpecsData.dataObservationDate && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100/90 text-emerald-900 border border-emerald-300 font-bold text-[10px]" title="Exact observation date and retail source of the benchmark price">
                              <Calendar className="w-2.5 h-2.5 text-emerald-700" />
                              <span>{groundedSpecsData.dataObservationDate}</span>
                            </span>
                          )}
                        </div>
                        <div className="flex items-baseline gap-2">
                          <span className="text-base font-black text-emerald-950">
                            {groundedSpecsData.recommendedSellingPriceMmk.toLocaleString()} MMK
                          </span>
                          {groundedSpecsData.marketPriceRangeMmk && (
                            <span className="text-xs text-emerald-700 font-medium">
                              (Market range: {groundedSpecsData.marketPriceRangeMmk.min.toLocaleString()} - {groundedSpecsData.marketPriceRangeMmk.max.toLocaleString()} MMK)
                            </span>
                          )}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => setSellingPrice(groundedSpecsData.recommendedSellingPriceMmk!)}
                        className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold shadow-xs transition-colors cursor-pointer shrink-0"
                      >
                        Set Selling Price to {groundedSpecsData.recommendedSellingPriceMmk.toLocaleString()} MMK
                      </button>
                    </div>

                    {/* Verified Store Sightings with Dates & Non-Broken Links */}
                    {groundedSpecsData.priceSightings && groundedSpecsData.priceSightings.length > 0 && (
                      <div className="pt-2 border-t border-emerald-200/60 space-y-2">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <span className="text-[10px] font-bold text-emerald-900 uppercase tracking-wider flex items-center gap-1">
                            <Store className="w-3 h-3 text-emerald-700" />
                            <span>Observed Retail Stores & Sighting Dates:</span>
                          </span>
                          <span className="text-[10px] text-emerald-700 font-medium">
                            Live store search & verified pages
                          </span>
                        </div>

                        {/* Direct Access Information Tip */}
                        <div className="p-2 bg-blue-50/90 border border-blue-200/90 rounded-lg flex items-start gap-1.5 text-[10px] text-blue-900 leading-normal">
                          <Facebook className="w-3.5 h-3.5 text-blue-600 shrink-0 mt-0.5" />
                          <div>
                            <span className="font-bold">Facebook Link Tip:</span> If direct links show <em>&quot;This content isn&apos;t available right now&quot;</em>, it is due to Facebook requiring user sign-in or private post permissions. Click <strong>&quot;Search Posts on Facebook&quot;</strong> or <strong>&quot;Google Result&quot;</strong> below to see the verified retail postings.
                          </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {groundedSpecsData.priceSightings.map((sighting, sIdx) => {
                            const deviceQuery = `${groundedSpecsData.brand || brand || ''} ${groundedSpecsData.model || model || name || ''}`.trim();
                            const fbSearchHref = sighting.facebookSearchUrl || `https://www.facebook.com/search/posts/?q=${encodeURIComponent(`${sighting.store} ${deviceQuery}`)}`;
                            const googleSearchHref = sighting.googleSearchUrl || `https://www.google.com/search?q=${encodeURIComponent(`site:facebook.com "${sighting.store}" "${deviceQuery}"`)}`;
                            const officialPageHref = sighting.officialPageUrl || sighting.url;

                            return (
                              <div key={sIdx} className="p-2.5 bg-white/95 border border-emerald-200/90 rounded-xl flex flex-col justify-between gap-2 text-[11px] shadow-2xs hover:border-emerald-300 transition-all">
                                <div className="flex items-start justify-between gap-2">
                                  <div>
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                      <span className="font-bold text-slate-900">{sighting.store}</span>
                                      <span className="text-[10px] text-emerald-800 font-bold px-1.5 py-0.2 bg-emerald-50 rounded border border-emerald-200">
                                        {sighting.date}
                                      </span>
                                    </div>
                                    {sighting.variant && (
                                      <span className="text-[10px] text-slate-500 font-mono block mt-0.5">
                                        Variant: {sighting.variant}
                                      </span>
                                    )}
                                  </div>
                                  <span className="font-mono font-black text-emerald-900 text-xs shrink-0">
                                    {sighting.priceMmk?.toLocaleString()} MMK
                                  </span>
                                </div>

                                {/* Working Access Buttons */}
                                <div className="space-y-1.5 pt-1 border-t border-slate-100">
                                  {/* Guaranteed Working Facebook Post Search */}
                                  <a
                                    href={fbSearchHref}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="w-full inline-flex items-center justify-between gap-1.5 px-2.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-[10px] font-bold shadow-2xs transition-all group cursor-pointer"
                                    title={`Search Facebook for "${sighting.store} ${deviceQuery}" posts`}
                                  >
                                    <div className="flex items-center gap-1.5 truncate">
                                      <Facebook className="w-3 h-3 text-white shrink-0" />
                                      <span className="truncate">Search Posts on Facebook</span>
                                    </div>
                                    <ExternalLink className="w-3 h-3 shrink-0 text-white/80 group-hover:translate-x-0.5 transition-transform" />
                                  </a>

                                  {/* Official Store Page & Google Result */}
                                  <div className="grid grid-cols-2 gap-1.5">
                                    {officialPageHref && (
                                      <a
                                        href={officialPageHref}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center justify-center gap-1 px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md border border-slate-200 text-[9.5px] font-semibold transition-colors"
                                        title={`Open official verified page of ${sighting.store}`}
                                      >
                                        <Store className="w-2.5 h-2.5 text-slate-500 shrink-0" />
                                        <span className="truncate">Store Page</span>
                                      </a>
                                    )}

                                    <a
                                      href={googleSearchHref}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex items-center justify-center gap-1 px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md border border-slate-200 text-[9.5px] font-semibold transition-colors"
                                      title={`Search Google index for "${sighting.store}" post citations`}
                                    >
                                      <Globe className="w-2.5 h-2.5 text-slate-500 shrink-0" />
                                      <span className="truncate">Google Result</span>
                                    </a>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Myanmar Market Summary */}
                {groundedSpecsData.myanmarMarketSummary && (
                  <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg text-[11px] text-slate-700 leading-relaxed whitespace-pre-wrap">
                    <span className="font-bold text-slate-900 block mb-0.5">Market Analysis:</span>
                    {groundedSpecsData.myanmarMarketSummary}
                  </div>
                )}

                {/* AI Token Usage & Cost Transparency Banner */}
                {groundedTokenUsage && (
                  <div className="p-2 bg-slate-50/80 border border-slate-200 rounded-lg flex items-center justify-between flex-wrap gap-2 text-[10px] text-slate-600">
                    <div className="flex items-center gap-1.5">
                      <Zap className="w-3 h-3 text-amber-500 shrink-0" />
                      <span className="font-bold text-slate-700">Task Tokens:</span>
                      <span className="font-mono font-bold bg-white px-1.5 py-0.5 rounded border border-slate-200 text-slate-800">
                        {groundedTokenUsage.totalTokens.toLocaleString()} tokens
                      </span>
                      <span className="text-slate-400">
                        ({groundedTokenUsage.promptTokens} in / {groundedTokenUsage.outputTokens} out)
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span className="text-slate-500 font-medium">Estimated AI Task Cost:</span>
                      <span 
                        className="font-mono font-bold text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200 cursor-help"
                        title={`Model tokens: ~$${groundedTokenUsage.tokenCostUsd} (${GEMINI_TEXT_DEFAULT}: $0.10/1M in, $0.40/1M out) + Google Search Grounding: $${groundedTokenUsage.searchGroundingCostUsd} (paid tier; AI Studio free tier provides 1,500 free queries/day)`}
                      >
                        ~${groundedTokenUsage.estimatedTotalCostUsd} USD (≈ {groundedTokenUsage.estimatedCostMmk.toLocaleString()} MMK)
                      </span>
                    </div>
                  </div>
                )}

                {/* Google Search Citations Sources */}
                {groundedSources.length > 0 && (
                  <div className="pt-2 border-t border-slate-100 flex items-center gap-1.5 flex-wrap text-[10px] text-slate-500">
                    <span className="font-bold text-slate-600">Google Grounding Sources:</span>
                    {groundedSources.map((src, sIdx) => (
                      <a
                        key={sIdx}
                        href={src.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 px-2 py-0.5 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded border border-blue-200 transition-colors font-medium"
                        title={src.title || src.url}
                      >
                        <span className="max-w-[130px] truncate">{src.title || src.url}</span>
                        <ExternalLink className="w-2.5 h-2.5 shrink-0" />
                      </a>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Product Photo Uploader */}
          <ProductPhotoUploader
            currentImageUrl={imageUrl}
            onImageChange={setImageUrl}
            productName={name || model || 'Product'}
            category={category}
            brand={brand}
          />

          {/* Step 1: Category, Subcategory & Condition / Child Category */}
          <div className="bg-slate-50/80 p-3 rounded-2xl border border-slate-200/90 space-y-2.5">
            <div className="flex items-center justify-between text-[11px] font-bold text-slate-600">
              <span className="flex items-center gap-1.5 text-indigo-700">
                <span className="w-4 h-4 rounded-full bg-indigo-100 text-indigo-700 flex items-center justify-center text-[10px]">1</span>
                <span>Taxonomy Classification: Category ➔ Subcategory ➔ Child Category / Variant</span>
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <div>
                <div className="h-5 mb-1.5 flex items-center justify-between gap-1 overflow-hidden">
                  <label className="block text-xs font-bold text-slate-700 truncate">
                    Category *
                  </label>
                </div>
                <select
                  id="new-product-category-select"
                  value={category}
                  onChange={(e) => handleCategoryChange(e.target.value as ProductCategory)}
                  className="h-9 w-full px-3 py-1.5 border border-slate-300 rounded-lg text-xs font-semibold text-slate-900 bg-white focus:ring-2 focus:ring-indigo-500 cursor-pointer"
                >
                  {CANONICAL_CATEGORIES.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <div className="h-5 mb-1.5 flex items-center justify-between gap-1 overflow-hidden">
                  <label className="block text-xs font-bold text-slate-700 truncate min-w-0">
                    Subcategory
                  </label>
                  {availableSubCategories.length > 0 && (
                    <span className="text-[10px] text-slate-400 font-medium shrink-0">({availableSubCategories.length})</span>
                  )}
                </div>
                <div className="relative">
                  <input
                    id="new-product-subcategory-input"
                    type="text"
                    autoComplete="off"
                    list="new-product-subcategory-datalist"
                    placeholder="Type or select subcategory..."
                    value={subCategory}
                    onChange={(e) => handleSubCategoryChange(e.target.value)}
                    className="h-9 w-full pl-3 pr-8 py-1.5 border border-slate-300 rounded-lg text-xs text-slate-900 font-medium bg-white focus:ring-2 focus:ring-indigo-500"
                  />
                  {subCategory && (
                    <button
                      type="button"
                      onClick={() => handleSubCategoryChange('')}
                      title="Clear Subcategory"
                      className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-full transition-colors cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <datalist id="new-product-subcategory-datalist">
                    {availableSubCategories.map((sub) => (
                      <option key={sub} value={sub} />
                    ))}
                  </datalist>
                </div>
              </div>

              {isPhone ? (
                <div>
                  <div className="h-5 mb-1.5 flex items-center justify-between gap-1 overflow-hidden">
                    <label className="block text-xs font-bold text-slate-700 truncate">Condition Grade</label>
                  </div>
                  <select
                    id="new-product-condition-select"
                    value={condition}
                    onChange={(e) => setCondition(e.target.value as DeviceCondition)}
                    className="h-9 w-full px-3 py-1.5 border border-slate-300 rounded-lg text-xs font-semibold text-slate-900 bg-white cursor-pointer"
                  >
                    <option value="brand_new">Brand New (Box Pack)</option>
                    <option value="used_grade_a_plus">Used - Grade A+ (Like New)</option>
                    <option value="used_grade_a">Used - Grade A (Minor Wear)</option>
                    <option value="used_grade_b">Used - Grade B (Visible Scratches)</option>
                    <option value="used_grade_c">Used - Grade C (Heavy Wear)</option>
                  </select>
                </div>
              ) : (
                <div>
                  <div className="h-5 mb-1.5 flex items-center justify-between gap-1 overflow-hidden">
                    <label 
                      className="block text-xs font-bold text-purple-800 truncate min-w-0 flex-1"
                      title={subCategory ? `${subCategory} Child Category / Variant` : 'Child Category / Variant'}
                    >
                      Child Category / Variant
                    </label>
                    {availableChildCategories.length > 0 && (
                      <span className="text-[10px] text-purple-600 font-bold shrink-0">({availableChildCategories.length} variants)</span>
                    )}
                  </div>
                  <div className="relative">
                    <input
                      id="new-product-child-category-input"
                      type="text"
                      autoComplete="off"
                      list="new-product-child-category-datalist"
                      placeholder={
                        subCategory
                          ? `Type ${subCategory} variant (e.g. V8, Type-C)...`
                          : 'Variant / Child category (e.g. V8, Type-C, GaN)...'
                      }
                      value={childCategory}
                      onChange={(e) => handleChildCategoryChange(e.target.value)}
                      className="h-9 w-full pl-3 pr-8 py-1.5 border border-purple-300 rounded-lg text-xs text-slate-900 font-medium bg-white focus:ring-2 focus:ring-purple-500"
                    />
                    {childCategory && (
                      <button
                        type="button"
                        onClick={() => handleChildCategoryChange('')}
                        title="Clear Variant"
                        className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-full transition-colors cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                    <datalist id="new-product-child-category-datalist">
                      {availableChildCategories.map((c) => (
                        <option key={c} value={c} />
                      ))}
                    </datalist>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Brand & Product Title / Model */}
          <div className="flex items-center justify-between flex-wrap gap-2 pt-1">
            <span className="text-xs font-bold text-slate-800">Product Identity & Specifications</span>
            <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-500 hover:text-slate-800 cursor-pointer select-none transition-colors">
              <input
                type="checkbox"
                checked={includeGlobalCatalog}
                onChange={(e) => toggleGlobalCatalog(e.target.checked)}
                className="w-3.5 h-3.5 rounded text-indigo-600 focus:ring-indigo-500 cursor-pointer"
              />
              <span>Include Global Catalog suggestions (1,000+ presets)</span>
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-bold text-slate-700">
                  Brand *
                </label>
                <span className="text-[10px] text-slate-400 font-medium">
                  {availableBrands.length > 0 
                    ? includeGlobalCatalog 
                      ? `(${availableBrands.length} suggestions)` 
                      : `(${availableBrands.length} in inventory)`
                    : 'New brand'}
                </span>
              </div>
              <div className="relative">
                <input
                  id="new-product-brand-input"
                  type="text"
                  autoComplete="off"
                  list="new-product-brand-datalist"
                  required
                  placeholder="Type or select brand..."
                  value={brand}
                  onChange={(e) => handleBrandChange(e.target.value)}
                  className="w-full pl-3 pr-8 py-2 border border-slate-300 rounded-lg text-xs font-semibold text-slate-900 bg-white focus:ring-2 focus:ring-indigo-500"
                />
                {brand && (
                  <button
                    type="button"
                    onClick={() => handleBrandChange('')}
                    title="Clear Brand"
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-full transition-colors cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
                <datalist id="new-product-brand-datalist">
                  {availableBrands.map((b) => (
                    <option key={b} value={b} />
                  ))}
                </datalist>
              </div>
            </div>

            <div className="sm:col-span-2">
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-bold text-slate-700">
                  Product Title / Model *
                </label>
                <span className="text-[10px] text-slate-400 font-medium">
                  {availableModels.length > 0 
                    ? includeGlobalCatalog 
                      ? `${availableModels.length} models available`
                      : `${availableModels.length} models in inventory`
                    : 'Type or search model'}
                </span>
              </div>
              <div className="relative">
                <input
                  ref={modelInputRef}
                  id="new-product-name-input"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  required
                  placeholder={brand ? `e.g. Model under ${brand}` : 'Type or search product model / title'}
                  value={name}
                  onFocus={() => setIsModelDropdownOpen(true)}
                  onChange={(e) => {
                    handleNameChange(e.target.value);
                    setIsModelDropdownOpen(true);
                  }}
                  className="w-full pl-3 pr-8 py-2 border border-slate-300 rounded-lg text-xs text-slate-900 font-medium bg-white focus:ring-2 focus:ring-indigo-500"
                />
                {name && (
                  <button
                    type="button"
                    onClick={() => {
                      handleNameChange('');
                      setIsModelDropdownOpen(true);
                    }}
                    title="Clear Product Name"
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-full transition-colors cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}

                {/* Filtered suggestions matching selected category, subcategory, child category, and brand */}
                {isModelDropdownOpen && filteredModelSuggestions.length > 0 && (
                  <div
                    ref={modelDropdownRef}
                    className="absolute left-0 right-0 top-full mt-1.5 bg-white border border-slate-200 rounded-xl shadow-xl max-h-56 overflow-y-auto z-50 p-1 divide-y divide-slate-100"
                  >
                    <div className="px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400 bg-slate-50/80 rounded-md flex items-center justify-between mb-1">
                      <span>
                        {brand && subCategory
                          ? `${brand} • ${subCategory} Models in Inventory`
                          : brand
                            ? `${brand} Models in Inventory`
                            : subCategory
                              ? `${subCategory} Models in Inventory`
                              : 'Registered Models in Inventory'}{' '}
                        ({filteredModelSuggestions.length})
                      </span>
                      <span className="text-[9px] text-slate-400 font-normal">Click to select</span>
                    </div>
                    {filteredModelSuggestions.map((m) => (
                      <button
                        key={m}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          handleModelSelect(m);
                          setIsModelDropdownOpen(false);
                        }}
                        className="w-full text-left px-3 py-2 rounded-lg text-xs font-medium text-slate-800 hover:bg-indigo-50 hover:text-indigo-700 flex items-center justify-between transition-colors group cursor-pointer"
                      >
                        <span className="font-semibold text-slate-900 group-hover:text-indigo-700">{m}</span>
                        <span className="text-[10px] text-slate-400 group-hover:text-indigo-500 font-normal">
                          {brand || CANONICAL_CATEGORIES.find(c => c.id === category)?.label}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Sister Variants Quick-Selector (If other variants of this model exist in catalog) */}
          {sisterVariants.length > 0 && !editingProduct && (
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold text-slate-700 flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-indigo-600" />
                  Existing Catalog Variants for &quot;{name}&quot; ({sisterVariants.length}):
                </span>
                <span className="text-[10px] text-slate-500">Click a variant to view or restock</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {sisterVariants.map((sv) => {
                  const isThisExactVariant = matchedExactVariant?.id === sv.id;
                  return (
                    <button
                      key={sv.id}
                      type="button"
                      onClick={() => handleSelectSisterVariant(sv)}
                      className={`px-2.5 py-1 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer ${
                        isThisExactVariant
                          ? 'bg-indigo-600 text-white shadow-xs'
                          : 'bg-white border border-slate-300 text-slate-700 hover:border-indigo-400 hover:bg-indigo-50/50'
                      }`}
                    >
                      <span>{formatVariantSpecsSummary(sv) || sv.childCategory || sv.variant || sv.subCategory || sv.name}</span>
                      <span className={`text-[10px] font-mono px-1 py-0.2 rounded ${
                        isThisExactVariant ? 'bg-indigo-800 text-indigo-100' : 'bg-slate-100 text-slate-600'
                      }`}>
                        {sv.stock} in stock
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Status Banner: Exact Variant Match VS New Variant */}
          {!editingProduct && (
            <div>
              {matchedExactVariant ? (
                <div className="flex items-center justify-between bg-emerald-50 border border-emerald-200 text-emerald-900 px-3.5 py-2 rounded-xl text-xs">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-bold flex items-center gap-1 text-emerald-700">
                      <Check className="w-4 h-4" /> Synced with Registered Item:
                    </span>
                    <span className="font-semibold">{matchedExactVariant.name}</span>
                    <span className="bg-emerald-100/80 text-emerald-800 font-bold px-1.5 py-0.5 rounded text-[11px]">
                      {formatVariantSpecsSummary(matchedExactVariant)}
                    </span>
                    <span className="text-emerald-700 font-mono text-[11px]">
                      (Cost: {settings.currencySymbol}{matchedExactVariant.costPrice.toLocaleString()}, Sell: {settings.currencySymbol}{matchedExactVariant.sellingPrice.toLocaleString()}, Stock: {matchedExactVariant.stock})
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={handleClearToNewItem}
                    className="text-[11px] font-bold text-emerald-800 hover:text-rose-600 hover:underline ml-2 cursor-pointer whitespace-nowrap"
                  >
                    Clear to New Item
                  </button>
                </div>
              ) : name.trim() ? (
                <div className="flex items-center justify-between bg-indigo-50/80 border border-indigo-200 text-indigo-900 px-3.5 py-2 rounded-xl text-xs">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-bold flex items-center gap-1 text-indigo-700">
                      <Layers className="w-3.5 h-3.5" /> Distinct Variant Configuration:
                    </span>
                    <span className="text-slate-700 font-medium">
                      Saving will register this as a <strong>new distinct variant</strong> with separate stock, pricing, and serial numbers.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={handleGenerateFreshVariantSku}
                    title="Generate a unique SKU code for this variant"
                    className="inline-flex items-center gap-1 text-[11px] font-bold text-indigo-700 hover:text-indigo-900 hover:underline cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" /> New SKU
                  </button>
                </div>
              ) : null}
            </div>
          )}

          {/* Phone Specific Specs */}
          {isPhone && (
            <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 space-y-3">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
                  <Smartphone className="w-4 h-4 text-indigo-600" />
                  Phone Variant Specifications
                </h4>
                <span className="text-[10px] text-slate-400">RAM, ROM & Color define unique variant identity</span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">RAM Capacity *</label>
                  <select
                    id="new-product-ram-select"
                    value={ram}
                    onChange={(e) => setRam(e.target.value)}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg text-xs bg-white text-slate-900 font-bold cursor-pointer focus:ring-2 focus:ring-indigo-500"
                  >
                    {RAM_PRESETS.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt === '-' ? '- None / N/A -' : opt}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">ROM Storage *</label>
                  <select
                    id="new-product-rom-select"
                    value={rom}
                    onChange={(e) => setRom(e.target.value)}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg text-xs bg-white text-slate-900 font-bold cursor-pointer focus:ring-2 focus:ring-indigo-500"
                  >
                    {ROM_PRESETS.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-xs font-semibold text-slate-600">Color Variant *</label>
                    {availableColors.length > 0 && (
                      <span className="text-[10px] text-slate-400 font-medium">({availableColors.length} colors)</span>
                    )}
                  </div>
                  <div className="relative">
                    <input
                      type="text"
                      list="new-product-colors-datalist"
                      placeholder="e.g. Natural Titanium"
                      value={color}
                      onChange={(e) => setColor(e.target.value)}
                      className="w-full px-3 py-1.5 border border-slate-300 rounded-lg text-xs bg-white text-slate-900 font-medium focus:ring-2 focus:ring-indigo-500"
                    />
                    <datalist id="new-product-colors-datalist">
                      {availableColors.map((c) => (
                        <option key={c} value={c} />
                      ))}
                    </datalist>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Battery Health %</label>
                  <input
                    type="number"
                    min="50"
                    max="100"
                    placeholder="100"
                    value={batteryHealth === 0 ? '' : batteryHealth}
                    onFocus={(e) => e.target.select()}
                    onClick={(e) => e.currentTarget.select()}
                    onChange={(e) => setBatteryHealth(e.target.value === '' ? 0 : parseInt(e.target.value) || 0)}
                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg text-xs bg-white text-slate-900"
                  />
                </div>
              </div>

              {/* IMEI Serial Numbers Manager (Dual IMEI Support) */}
              <div className="pt-2">
                <div className="flex items-center justify-between mb-1.5 flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <Smartphone className="w-4 h-4 text-indigo-600" />
                    <label className="text-xs font-bold text-slate-800">
                      Serialized Phone Stock ({imeiPairs.length} {imeiPairs.length === 1 ? 'Unit' : 'Units'})
                    </label>
                  </div>
                  <div className="flex items-center gap-3">
                    <label className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-600 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={dualImei}
                        onChange={(e) => setDualImei(e.target.checked)}
                        className="w-3.5 h-3.5 text-indigo-600 rounded border-slate-300 focus:ring-indigo-500"
                      />
                      <span>Dual SIM (2 IMEIs per phone)</span>
                    </label>
                    <button
                      type="button"
                      onClick={handleGenerateRandomImeis}
                      className="px-2 py-0.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-semibold rounded border border-slate-300 cursor-pointer"
                    >
                      Generate Test IMEIs
                    </button>
                  </div>
                </div>

                {/* Input Fields for IMEI 1 & IMEI 2 (Locked in Edit Mode — use Adjust Stock or Purchase Receive) */}
                {editingProduct ? (
                  <div className="bg-amber-50/70 border border-amber-200 rounded-xl px-3 py-2 text-[11px] text-amber-900 font-medium mb-2 flex items-center gap-2">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    <span>
                      Serialized IMEI units are read-only while editing catalog details. Use <strong>Adjust Stock</strong> or <strong>Purchase Receive</strong> to add or remove units.
                    </span>
                  </div>
                ) : (
                <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 space-y-2 mb-2">
                  <div className={`grid gap-2 ${dualImei ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'}`}>
                    <div>
                      <label className="block text-[10px] font-bold text-indigo-900 uppercase tracking-wider mb-0.5">
                        IMEI 1 (Primary SIM) *
                      </label>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        maxLength={15}
                        placeholder="15-digit numeric IMEI (e.g. 358291048291041)"
                        value={newImei1Input}
                        onChange={(e) => setNewImei1Input(e.target.value.replace(/\D/g, '').slice(0, 15))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && (!dualImei || !newImei2Input)) {
                            e.preventDefault();
                            handleAddImeiPair();
                          } else if (!/^[0-9]$/.test(e.key) && !['Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'Tab', 'Enter'].includes(e.key) && !e.ctrlKey && !e.metaKey) {
                            e.preventDefault();
                          }
                        }}
                        onPaste={(e) => {
                          e.preventDefault();
                          const paste = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 15);
                          setNewImei1Input(paste);
                        }}
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs font-mono font-bold text-slate-900 bg-white focus:ring-1 focus:ring-indigo-500"
                      />
                    </div>

                    {dualImei && (
                      <div>
                        <label className="block text-[10px] font-bold text-purple-900 uppercase tracking-wider mb-0.5">
                          IMEI 2 (Secondary SIM / eSIM)
                        </label>
                        <input
                          type="text"
                          inputMode="numeric"
                          pattern="[0-9]*"
                          maxLength={15}
                          placeholder="15-digit numeric IMEI (e.g. 358291048291042)"
                          value={newImei2Input}
                          onChange={(e) => setNewImei2Input(e.target.value.replace(/\D/g, '').slice(0, 15))}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleAddImeiPair();
                            } else if (!/^[0-9]$/.test(e.key) && !['Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'Tab', 'Enter'].includes(e.key) && !e.ctrlKey && !e.metaKey) {
                              e.preventDefault();
                            }
                          }}
                          onPaste={(e) => {
                            e.preventDefault();
                            const paste = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 15);
                            setNewImei2Input(paste);
                          }}
                          className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs font-mono font-bold text-slate-900 bg-white focus:ring-1 focus:ring-purple-500"
                        />
                      </div>
                    )}
                  </div>

                  {imeiError && (
                    <div className="p-2 bg-rose-50 border border-rose-200 rounded-lg flex items-start justify-between gap-2 text-xs text-rose-700">
                      <div className="flex items-start gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0 mt-0.5" />
                        <span className="font-semibold">{imeiError}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setImeiError(null)}
                        className="text-rose-500 hover:text-rose-700 shrink-0 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}

                  <div className="flex justify-end pt-1">
                    <button
                      type="button"
                      onClick={handleAddImeiPair}
                      disabled={!newImei1Input.trim()}
                      className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-bold rounded-lg cursor-pointer flex items-center gap-1 transition-colors"
                    >
                      <Plus className="w-3.5 h-3.5" /> Add Phone Unit to Stock
                    </button>
                  </div>
                </div>
                )}

                {/* Paired IMEI List Display */}
                {imeiPairs.length > 0 ? (
                  <div className="space-y-1.5 max-h-36 overflow-y-auto p-2 bg-white rounded-xl border border-slate-200">
                    {imeiPairs.map((pair, idx) => (
                      <div
                        key={idx}
                        className="flex items-center justify-between px-3 py-1.5 bg-slate-50 hover:bg-slate-100/80 rounded-lg border border-slate-200/80 text-xs"
                      >
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-bold text-slate-500 text-[11px] w-6">
                            #{idx + 1}
                          </span>
                          <div className="flex items-center gap-2 flex-wrap font-mono">
                            <span className="bg-indigo-50 border border-indigo-200 text-indigo-900 px-2 py-0.5 rounded text-[11px] font-semibold">
                              IMEI 1: {formatImei(pair.imei1)}
                            </span>
                            {pair.imei2 && (
                              <span className="bg-purple-50 border border-purple-200 text-purple-900 px-2 py-0.5 rounded text-[11px] font-semibold">
                                IMEI 2: {formatImei(pair.imei2)}
                              </span>
                            )}
                            {pair.status && pair.status !== 'In Stock' && pair.status !== 'Available' && (
                              <span className="bg-amber-50 border border-amber-200 text-amber-800 px-1.5 py-0.5 rounded text-[10px] font-sans font-bold">
                                {pair.status}
                              </span>
                            )}
                            {pair.locationName && (
                              <span className="bg-slate-100 border border-slate-200 text-slate-600 px-1.5 py-0.5 rounded text-[10px] font-sans font-semibold">
                                {pair.locationName}
                              </span>
                            )}
                          </div>
                        </div>

                        {!editingProduct && (
                          <button
                            type="button"
                            onClick={() => handleRemoveImeiPair(idx)}
                            title="Remove unit"
                            className="text-slate-400 hover:text-rose-600 p-1 rounded hover:bg-rose-50 transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="py-3 px-4 text-center bg-slate-50 border border-dashed border-slate-300 rounded-xl text-slate-400 text-xs">
                    No phone IMEIs added yet.
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Pricing & Stock Numbers */}
          <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 space-y-3">
            {/* Action Toolbar Header around Pricing Div */}
            <div className="flex items-center justify-between flex-wrap gap-2 pb-2.5 border-b border-slate-200">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                  <Calculator className="w-3.5 h-3.5 text-indigo-600" />
                  Pricing & Stock
                </span>
                {costPrice > 0 && sellingPrice > 0 && (
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold flex items-center gap-1 ${
                    sellingPrice >= costPrice
                      ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                      : 'bg-rose-100 text-rose-800 border border-rose-200'
                  }`}>
                    <TrendingUp className="w-3 h-3" />
                    {sellingPrice >= costPrice
                      ? `+${settings.currencySymbol}${(sellingPrice - costPrice).toLocaleString()} (${Math.round(((sellingPrice - costPrice) / sellingPrice) * 100)}% margin)`
                      : `Loss: -${settings.currencySymbol}${(costPrice - sellingPrice).toLocaleString()}`}
                  </span>
                )}
              </div>

              {/* Price Calculation Tool Action Buttons */}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  id="btn-quick-auto-calc-selling-price"
                  onClick={handleQuickCalculateFormula}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-white hover:bg-indigo-50 active:bg-indigo-100 text-indigo-700 hover:text-indigo-900 border border-indigo-200 hover:border-indigo-300 rounded-lg text-xs font-bold transition-all shadow-2xs cursor-pointer"
                  title="Automatically calculate selling price from cost price using the 3-step formula (6% + 20,000 + Surcharge + Rounding)"
                >
                  <Calculator className="w-3.5 h-3.5 text-indigo-600" />
                  <span>Auto-Calculate Price</span>
                </button>

                <button
                  type="button"
                  id="btn-open-price-formula-modal"
                  onClick={() => setIsFormulaCalculatorOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 active:bg-indigo-800 text-white rounded-lg text-xs font-bold transition-all shadow-xs cursor-pointer"
                  title="Open Formula Price Calculator Tool (Single Calculation, Batch Price List Processor & Rule Settings)"
                >
                  <Calculator className="w-3.5 h-3.5 text-indigo-200" />
                  <span>Price Formula Tool</span>
                </button>
              </div>
            </div>

            {/* Quick Notification Pill */}
            {autoCalcNotice && (
              <div className="px-3 py-2 bg-indigo-50/90 border border-indigo-200 rounded-lg text-xs font-semibold text-indigo-900 flex items-center justify-between animate-fadeIn">
                <div className="flex items-center gap-2">
                  <Check className="w-4 h-4 text-indigo-600 shrink-0" />
                  <span>{autoCalcNotice}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setAutoCalcNotice(null)}
                  className="text-indigo-400 hover:text-indigo-700 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* FOC / Promotional Gift Item Toggle & Accounting Options */}
            <div className={`p-3 rounded-xl border transition-all ${
              isGiftItem 
                ? 'bg-purple-50/80 border-purple-300 shadow-2xs' 
                : 'bg-white border-slate-200'
            }`}>
              <div className="flex items-center justify-between flex-wrap gap-2">
                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    id="new-product-is-foc-checkbox"
                    checked={isGiftItem}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setIsGiftItem(checked);
                      if (checked) {
                        if (focType === 'supplier_bonus' || focType === 'shop_funded_expensed') {
                          setCostPrice(0);
                        }
                        if (sellingPrice === 0) {
                          setSellingPrice(0);
                        }
                      }
                    }}
                    className="w-4 h-4 rounded text-purple-600 focus:ring-purple-500 cursor-pointer"
                  />
                  <div className="flex items-center gap-1.5 font-bold text-xs text-purple-950">
                    <Gift className="w-3.5 h-3.5 text-purple-600" />
                    <span>Register as FOC / Promotional Gift (အခမဲ့ / ပရိုမိုးရှင်းလက်ဆောင် ပစ္စည်းအဖြစ် သတ်မှတ်မည်)</span>
                  </div>
                </label>
                {isGiftItem && (
                  <span className="px-2 py-0.5 bg-purple-200 text-purple-900 rounded-full text-[10px] font-black tracking-wide uppercase border border-purple-300">
                    🎁 FOC GIFT ITEM
                  </span>
                )}
              </div>

              {isGiftItem && (
                <div className="mt-2.5 pt-2.5 border-t border-purple-200/80 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="block text-[11px] font-bold text-purple-950 mb-1">
                      FOC Type / Accounting Source:
                    </label>
                    <select
                      value={focType}
                      onChange={(e) => {
                        const val = e.target.value as any;
                        setFocType(val);
                        if (val === 'supplier_bonus' || val === 'shop_funded_expensed') {
                          setCostPrice(0);
                        }
                      }}
                      className="w-full px-2.5 py-1.5 bg-white border border-purple-300 rounded-lg text-xs font-semibold text-purple-900 focus:ring-2 focus:ring-purple-500 focus:outline-hidden cursor-pointer"
                    >
                      <option value="supplier_bonus">Supplier Bonus (Free Stock / Cost 0 Ks)</option>
                      <option value="shop_funded_asset">Shop-Funded Inventory Gift (Asset with Cost)</option>
                      <option value="shop_funded_expensed">Pre-Expensed Promo Giveaway (Already Expensed / Cost 0 Ks)</option>
                    </select>
                  </div>

                  <div className="text-[11px] text-purple-800 bg-white/80 p-2 rounded-lg border border-purple-200 flex items-center leading-relaxed">
                    {focType === 'supplier_bonus' && (
                      <span>💡 Supplier ထံမှ အလကားရသော Stock ဖြစ်သဖြင့် Cost = 0 Ks ဖြစ်ပြီး အရင်းငွေမကျခံရပါ။</span>
                    )}
                    {focType === 'shop_funded_asset' && (
                      <span>💡 ဆိုင်မှ ငွေဖြင့်ဝယ်ယူထားသော Stock ဖြစ်ပြီး လက်ဆောင်ပေးချိန်တွင် Marketing စရိတ်သို့ လွှဲပြောင်းပါမည်။</span>
                    )}
                    {focType === 'shop_funded_expensed' && (
                      <span>💡 ဝယ်ယူကတည်းက စရိတ်ပြထားပြီးဖြစ်သဖြင့် ပေးချိန်တွင် ငွေစာရင်း ထပ်မံမနုတ်ပါ (Double-deduction ကာကွယ်ထားသည်)။</span>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Inputs Grid */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 items-start">
              <div>
                <div className="h-6 mb-1.5 flex items-center justify-between gap-1 min-w-0">
                  <label className="text-xs font-bold text-slate-700 truncate min-w-0 flex-1" title={`Cost Price (${settings.currencySymbol})`}>
                    Cost Price ({settings.currencySymbol}) {isGiftItem && (focType === 'supplier_bonus' || focType === 'shop_funded_expensed') && <span className="text-purple-600 font-semibold">(0 Ks)</span>}
                  </label>
                </div>
                <input
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="any"
                  placeholder="0"
                  value={costPrice === 0 ? (isGiftItem ? 0 : '') : costPrice}
                  onFocus={(e) => e.target.select()}
                  onClick={(e) => e.currentTarget.select()}
                  onKeyDown={(e) => {
                    if (['e', 'E', '+', '-'].includes(e.key)) {
                      e.preventDefault();
                    }
                  }}
                  onChange={(e) => {
                    const val = e.target.value;
                    setCostPrice(val === '' ? 0 : Math.max(0, parseFloat(val) || 0));
                  }}
                  className={`h-9 w-full px-3 py-2 border rounded-lg text-xs font-bold text-slate-900 bg-white focus:ring-2 transition-all ${
                    costPrice <= 0 && !isGiftItem
                      ? 'border-2 border-rose-500 focus:border-rose-600 focus:ring-rose-200 ring-1 ring-rose-400/50 bg-rose-50/20'
                      : 'border-slate-300 focus:ring-indigo-500'
                  }`}
                />
                {costPrice <= 0 && !isGiftItem ? (
                  <span className="text-[10px] text-rose-600 font-semibold mt-1 flex items-center gap-1">
                    <AlertTriangle className="w-2.5 h-2.5 shrink-0 text-rose-500" />
                    Cost 0 Ks (unpriced warning)
                  </span>
                ) : (
                  <span className="text-[10px] text-slate-400 mt-1 block truncate">
                    {isGiftItem ? 'Stock cost asset valuation' : 'Base purchase cost'}
                  </span>
                )}
              </div>

              <div>
                <div className="h-6 mb-1.5 flex items-center justify-between gap-1 min-w-0">
                  <label className="text-xs font-bold text-slate-700 truncate min-w-0 flex-1" title={`Selling Price / Retail Price (${settings.currencySymbol})`}>
                    Selling Price ({settings.currencySymbol}) {isGiftItem ? <span className="text-purple-700 font-bold">(Free)</span> : (sellingPrice <= 0 ? <span className="text-rose-500 font-bold">* (0 Ks)</span> : '*')}
                  </label>
                  {!isGiftItem ? (
                    <button
                      type="button"
                      onClick={handleQuickCalculateFormula}
                      className="text-[10px] font-bold text-indigo-600 hover:text-indigo-800 hover:underline inline-flex items-center gap-0.5 cursor-pointer shrink-0"
                      title="Auto-calculate with 3-step formula"
                    >
                      <Calculator className="w-2.5 h-2.5 text-indigo-600" />
                      <span>Auto</span>
                    </button>
                  ) : (
                    sellingPrice > 0 && (
                      <button
                        type="button"
                        onClick={() => setSellingPrice(0)}
                        className="text-[10px] font-bold text-purple-700 hover:text-purple-900 hover:underline cursor-pointer shrink-0"
                        title="Set selling price to 0 Ks for free promotional item"
                      >
                        Set 0
                      </button>
                    )
                  )}
                </div>
                <input
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="any"
                  placeholder={isGiftItem ? "0 (Free Gift)" : "0"}
                  value={sellingPrice === 0 ? (isGiftItem ? 0 : '') : sellingPrice}
                  onFocus={(e) => e.target.select()}
                  onClick={(e) => e.currentTarget.select()}
                  onKeyDown={(e) => {
                    if (['e', 'E', '+', '-'].includes(e.key)) {
                      e.preventDefault();
                    }
                  }}
                  onChange={(e) => {
                    const val = e.target.value;
                    setSellingPrice(val === '' ? 0 : Math.max(0, parseFloat(val) || 0));
                  }}
                  className={`h-9 w-full px-3 py-2 border rounded-lg text-xs font-black bg-white focus:ring-2 transition-all ${
                    isGiftItem 
                      ? 'border-purple-300 text-purple-900 focus:ring-purple-500' 
                      : (sellingPrice <= 0 
                          ? 'border-2 border-rose-500 focus:border-rose-600 focus:ring-rose-200 ring-1 ring-rose-400/50 bg-rose-50/20 text-rose-900' 
                          : 'border-slate-300 text-emerald-700 focus:ring-emerald-500')
                  }`}
                />
                {!isGiftItem && sellingPrice <= 0 ? (
                  <span className="text-[10px] text-rose-600 font-semibold mt-1 flex items-center gap-1">
                    <AlertTriangle className="w-2.5 h-2.5 shrink-0 text-rose-500" />
                    Price 0 Ks (unpriced warning)
                  </span>
                ) : (
                  <span className="text-[10px] text-slate-400 mt-1 block truncate">
                    {isGiftItem ? '0 Ks for free gift (or ref price)' : 'Manual or formula-generated'}
                  </span>
                )}
              </div>

              <div>
                <div className="h-6 mb-1.5 flex items-center justify-between gap-1 min-w-0">
                  <label className="text-xs font-bold text-slate-700 truncate min-w-0 flex-1">Quantity in Stock</label>
                  {editingProduct && (
                    <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 shrink-0">
                      Read-only
                    </span>
                  )}
                </div>
                <input
                  type="number"
                  min="0"
                  placeholder="0"
                  disabled={Boolean(editingProduct) || (isPhone && imeiPairs.length > 0)}
                  value={
                    isPhone && imeiPairs.length > 0
                      ? imeiPairs.length
                      : editingProduct
                        ? editingProduct.stock
                        : stock === 0
                          ? ''
                          : stock
                  }
                  onFocus={(e) => e.target.select()}
                  onClick={(e) => e.currentTarget.select()}
                  onChange={(e) => setStock(e.target.value === '' ? 0 : parseInt(e.target.value) || 0)}
                  className="h-9 w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-bold text-slate-900 bg-white disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed"
                />
                <span className="text-[10px] text-slate-400 mt-1 block truncate" title={editingProduct ? 'Use Adjust Stock or Purchase Receive to change stock levels' : undefined}>
                  {editingProduct
                    ? 'Use Adjust Stock / Purchase Receive'
                    : isPhone && imeiPairs.length > 0
                      ? 'Locked to IMEI count'
                      : matchedExactVariant
                        ? `Qty to add (current stock: ${matchedExactVariant.stock})`
                        : 'Available units'}
                </span>
              </div>

              <div>
                <div className="h-6 mb-1.5 flex items-center justify-between gap-1 min-w-0">
                  <label className="text-xs font-bold text-slate-700 truncate min-w-0 flex-1">Low Stock Alert</label>
                </div>
                <input
                  type="number"
                  min="0"
                  placeholder="0"
                  value={minStockAlert}
                  onFocus={(e) => e.target.select()}
                  onClick={(e) => e.currentTarget.select()}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === '') {
                      setMinStockAlert('');
                    } else {
                      const parsed = parseInt(val, 10);
                      setMinStockAlert(isNaN(parsed) ? 0 : Math.max(0, parsed));
                    }
                  }}
                  onBlur={() => {
                    if (minStockAlert === '' || isNaN(Number(minStockAlert))) {
                      setMinStockAlert(0);
                    }
                  }}
                  className="h-9 w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-bold text-slate-900 bg-white focus:ring-2 focus:ring-indigo-500"
                />
                <span className="text-[10px] text-slate-400 mt-1 block truncate">
                  {typeof minStockAlert === 'number' && minStockAlert === 0 ? '0 = alert only when out of stock' : 'Min alert threshold'}
                </span>
              </div>
            </div>
          </div>

          {/* Barcode & Warranty */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-start">
            <div>
              <div className="h-5 mb-1 flex items-center justify-between gap-1.5">
                <label className="block text-xs font-semibold text-slate-700 truncate whitespace-nowrap">Barcode / UPC</label>
                {duplicateBarcodeProduct && (
                  <button
                    type="button"
                    onClick={() => {
                      setBarcode(StorageService.generateUniqueBarcode(catalogProductPool));
                      setFormError(null);
                    }}
                    className="inline-flex items-center gap-1 text-[10px] font-bold text-indigo-600 hover:text-indigo-800 cursor-pointer shrink-0 whitespace-nowrap"
                    title="Generate a unique barcode"
                  >
                    <RefreshCw className="w-3 h-3" />
                    New
                  </button>
                )}
              </div>
              <div className="relative">
                <input
                  type="text"
                  value={barcode}
                  onChange={(e) => {
                    setBarcode(e.target.value);
                    if (formError) setFormError(null);
                  }}
                  className={`h-9 w-full px-3 py-2 border rounded-lg text-xs font-mono text-slate-900 focus:outline-hidden focus:ring-2 ${
                    duplicateBarcodeProduct
                      ? 'border-rose-500 bg-rose-50/60 focus:ring-rose-500'
                      : 'border-slate-300 focus:ring-indigo-500'
                  }`}
                />
              </div>
              {duplicateBarcodeProduct && (
                <p className="mt-1 text-[11px] font-semibold text-rose-600 flex items-start gap-1 leading-snug">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>
                    Duplicate Barcode: already used by <strong>{duplicateBarcodeProduct.name}</strong>
                    {duplicateBarcodeProduct.sku ? ` (${duplicateBarcodeProduct.sku})` : ''}.
                  </span>
                </p>
              )}
            </div>

            <div>
              <div className="h-5 mb-1 flex items-center justify-between gap-1.5">
                <label className="block text-xs font-semibold text-slate-700 truncate whitespace-nowrap">SKU / Item Code</label>
                {!matchedExactVariant && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsSkuAutoSync(true);
                      setSku(
                        StorageService.generateUniqueSku(
                          buildCurrentSkuSpecs(),
                          catalogProductPool,
                          excludeCodeOwnerId
                        )
                      );
                      setFormError(null);
                    }}
                    className={`inline-flex items-center gap-1 text-[10px] font-bold cursor-pointer shrink-0 whitespace-nowrap px-1.5 py-0.5 rounded border ${
                      duplicateSkuProduct
                        ? 'text-rose-600 bg-rose-50 border-rose-200 hover:text-rose-800'
                        : isSkuAutoSync && !editingProduct
                          ? 'text-emerald-700 bg-emerald-50 border-emerald-200 hover:bg-emerald-100'
                          : 'text-indigo-600 bg-indigo-50 border-indigo-200 hover:bg-indigo-100'
                    }`}
                    title="Auto-generate structured SKU from Subcategory, Brand, Model, and Child Category / Color"
                  >
                    <RefreshCw className="w-2.5 h-2.5" />
                    {duplicateSkuProduct ? 'New' : 'Auto'}
                  </button>
                )}
              </div>
              <input
                type="text"
                value={sku}
                placeholder={isPhone ? 'Auto: SUB-BRAND-MODEL-COLOR' : 'Auto: SUB-BRAND-MODEL-CHILD'}
                onChange={(e) => {
                  setIsSkuAutoSync(false);
                  setSku(e.target.value);
                  if (formError) setFormError(null);
                }}
                className={`h-9 w-full px-3 py-2 border rounded-lg text-xs font-mono text-slate-900 focus:outline-hidden focus:ring-2 ${
                  duplicateSkuProduct
                    ? 'border-rose-500 bg-rose-50/60 focus:ring-rose-500'
                    : 'border-slate-300 focus:ring-indigo-500'
                }`}
              />
              {duplicateSkuProduct && (
                <p className="mt-1 text-[11px] font-semibold text-rose-600 flex items-start gap-1 leading-snug">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>
                    Duplicate SKU: already used by <strong>{duplicateSkuProduct.name}</strong>
                    {duplicateSkuProduct.barcode ? ` (Barcode: ${duplicateSkuProduct.barcode})` : ''}.
                  </span>
                </p>
              )}
            </div>

            <div>
              <div className="h-5 mb-1 flex items-center justify-between gap-1.5">
                <label className="block text-xs font-semibold text-slate-700 truncate whitespace-nowrap">Warranty Period (Months)</label>
              </div>
              <input
                type="number"
                placeholder="0"
                value={warrantyMonths === 0 ? '' : warrantyMonths}
                onFocus={(e) => e.target.select()}
                onClick={(e) => e.currentTarget.select()}
                onChange={(e) => setWarrantyMonths(e.target.value === '' ? 0 : parseInt(e.target.value) || 0)}
                className="h-9 w-full px-3 py-2 border border-slate-300 rounded-lg text-xs text-slate-900"
              />
            </div>
          </div>

          {/* Description */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Product Description / Feature Notes</label>
            <textarea
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="e.g. 100W SUPERVOOC charging, OLED display, Includes fast charger in box..."
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs text-slate-900"
            />
          </div>

          {/* Form Error / Duplicate Block Notice */}
          {(formError || duplicateSkuProduct || duplicateBarcodeProduct) && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
              <span>
                {formError ||
                  (duplicateBarcodeProduct
                    ? `Cannot save: Barcode "${barcode.trim()}" is already assigned to "${duplicateBarcodeProduct.name}". Please enter a unique barcode or click "New Code".`
                    : `Cannot save: SKU "${sku.trim()}" is already assigned to "${duplicateSkuProduct?.name}". Please enter a unique SKU or click "New SKU".`)}
              </span>
            </div>
          )}

          {/* Footer */}
          <div className="pt-4 border-t border-slate-200 flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={onClose}
              className={`px-4 py-2 text-xs font-bold rounded-xl transition-all cursor-pointer ${
                showSessionLogPanel && sessionAddedItems.length > 0
                  ? 'bg-slate-800 hover:bg-slate-900 text-white shadow-xs'
                  : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
              }`}
            >
              {showSessionLogPanel && sessionAddedItems.length > 0
                ? `Done & Close (${sessionAddedItems.length} added)`
                : 'Cancel'}
            </button>

            <button
              type="submit"
              disabled={Boolean(duplicateSkuProduct || duplicateBarcodeProduct)}
              className={`inline-flex items-center gap-2 px-6 py-2.5 font-bold text-xs rounded-xl transition-all ${
                duplicateSkuProduct || duplicateBarcodeProduct
                  ? 'bg-slate-300 text-slate-500 cursor-not-allowed'
                  : 'bg-indigo-600 hover:bg-indigo-700 text-white shadow-md hover:shadow-lg cursor-pointer'
              }`}
            >
              <Check className="w-4 h-4" />
              {editingProduct
                ? 'Save Changes'
                : showSessionLogPanel
                ? (matchedExactVariant ? 'Restock & Add Next' : 'Save & Add Next')
                : (matchedExactVariant ? 'Update / Restock Variant' : 'Save as New Variant')}
            </button>
          </div>

        </form>

        {/* Live Session Added Items Text Box Panel */}
        {showSessionLogPanel && (
          <aside className="w-full lg:w-80 xl:w-96 shrink-0 border-t lg:border-t-0 lg:border-l border-slate-200 bg-slate-50/90 p-4 flex flex-col gap-2.5 max-h-60 lg:max-h-none">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ClipboardList className="w-4 h-4 text-indigo-600" />
                <h3 className="text-xs font-bold text-slate-900">
                  Added Items ({sessionAddedItems.length})
                </h3>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleCopyAddedItemsLog}
                  disabled={sessionAddedItems.length === 0}
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-bold border transition-all ${
                    sessionAddedItems.length === 0
                      ? 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed'
                      : 'bg-white hover:bg-indigo-50 text-slate-700 border-slate-300 cursor-pointer'
                  }`}
                  title="Copy added items list"
                >
                  {copiedAddedLog ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                  {copiedAddedLog ? 'Copied' : 'Copy'}
                </button>
                {sessionAddedItems.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setSessionAddedItems([]);
                      setLastAddedNotice(null);
                    }}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-bold border border-slate-300 bg-white hover:bg-rose-50 hover:text-rose-700 hover:border-rose-200 text-slate-600 transition-all cursor-pointer"
                    title="Clear display list (saved items stay in inventory)"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            {lastAddedNotice && (
              <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] font-semibold flex items-start gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5 text-emerald-600" />
                <span>{lastAddedNotice}</span>
              </div>
            )}

            <textarea
              readOnly
              value={addedItemsTextBoxValue}
              placeholder="Items you add will appear in this box without closing the window..."
              className="flex-1 w-full min-h-[120px] resize-none rounded-xl border border-slate-300 bg-white p-3 text-[11px] font-mono leading-relaxed text-slate-800 placeholder:text-slate-400 focus:outline-hidden focus:ring-2 focus:ring-indigo-500"
            />

            <div className="flex items-center justify-between text-[11px] text-slate-500 pt-0.5">
              <span>Total items: <strong className="text-slate-800">{sessionAddedItems.length}</strong></span>
              <span>Total units: <strong className="text-emerald-700">+{sessionTotalUnits}</strong></span>
            </div>
          </aside>
        )}
        </div>

        {/* AI Box Scanner Modal */}
        <BoxScannerModal
          isOpen={isBoxScannerOpen}
          onClose={() => setIsBoxScannerOpen(false)}
          onApplySpecs={handleApplyBoxSpecs}
          targetContextName="Inventory Item / Variant"
        />

        {/* Pricing Formula Tool Modal */}
        {isFormulaCalculatorOpen && (
          <PriceFormulaModal
            initialCost={costPrice}
            productName={name || model || 'Product Item'}
            currencySymbol={settings.currencySymbol}
            zIndexClass="z-[90]"
            onClose={() => setIsFormulaCalculatorOpen(false)}
            onApplySellingPrice={(calcPrice, breakdown) => {
              setSellingPrice(calcPrice);
              setIsFormulaCalculatorOpen(false);
              setAutoCalcNotice(
                `Applied formula price: ${settings.currencySymbol}${calcPrice.toLocaleString()}${
                  breakdown ? ` (Profit: +${settings.currencySymbol}${breakdown.profit.toLocaleString()}, ${breakdown.marginPercent}% margin)` : ''
                }`
              );
              setTimeout(() => setAutoCalcNotice(null), 4000);
            }}
          />
        )}

      </div>
    </div>
  );
};
