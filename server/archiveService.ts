import { collection, getDocs, writeBatch, doc, query, where, type QueryConstraint } from 'firebase/firestore';
import { ref, uploadString, getDownloadURL, listAll, getMetadata } from 'firebase/storage';
import { Parser } from 'json2csv';
import { db, storage } from '../src/lib/firebase';
import { ensureAuth } from './posFirestoreService';
import type { Sale } from '../src/types';

export interface ArchiveRequestOptions {
  startDate?: string;
  endDate?: string;
  olderThanDate?: string;
  previewOnly?: boolean;
  fileNamePrefix?: string;
}

export interface ArchiveResult {
  success: boolean;
  message: string;
  count: number;
  storagePath?: string;
  downloadUrl?: string;
  fileSize?: number;
  deletedIds?: string[];
  purgedLegacyCount?: number;
  dateRange?: {
    startDate: string;
    endDate: string;
  };
  archivedAt?: string;
  preview?: {
    totalGrandTotal: number;
    sampleInvoices: string[];
    earliestDate: string;
    latestDate: string;
  };
}

export interface ArchiveFileInfo {
  name: string;
  fullPath: string;
  size: number;
  timeCreated: string;
  downloadUrl: string;
}

/**
 * Extracts a numeric timestamp from various Firestore date representations
 * (ISO string, Timestamp object, millisecond number).
 */
function extractTimestamp(rawDate: any): number | null {
  if (!rawDate) return null;
  if (typeof rawDate?.toDate === 'function') {
    return rawDate.toDate().getTime();
  }
  if (typeof rawDate?.seconds === 'number') {
    return rawDate.seconds * 1000;
  }
  if (typeof rawDate === 'string' || typeof rawDate === 'number') {
    const t = new Date(rawDate).getTime();
    return isNaN(t) ? null : t;
  }
  return null;
}

/**
 * Normalizes date bounds from the request using Myanmar Standard Time (UTC+06:30)
 * so sales between 00:00 and 06:30 MMT are never shifted into the previous UTC day.
 */
function parseMyanmarDateBound(rawDateStr: string, isEndOfDay: boolean): number | null {
  const clean = rawDateStr.trim();
  const datePart = clean.split('T')[0];
  if (/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
    const isoWithMmt = `${datePart}T${isEndOfDay ? '23:59:59.999' : '00:00:00.000'}+06:30`;
    const parsed = new Date(isoWithMmt);
    if (!isNaN(parsed.getTime())) {
      return parsed.getTime();
    }
  }
  const fallback = new Date(clean);
  if (!isNaN(fallback.getTime())) {
    if (isEndOfDay) fallback.setHours(23, 59, 59, 999);
    else fallback.setHours(0, 0, 0, 0);
    return fallback.getTime();
  }
  return null;
}

function parseDateBounds(options: ArchiveRequestOptions): { startTime: number; endTime: number; startStr: string; endStr: string } {
  let startTime = 0;
  let endTime = Infinity;
  let startStr = '';
  let endStr = '';

  if (options.olderThanDate) {
    const t = parseMyanmarDateBound(options.olderThanDate, true);
    if (t !== null) {
      endTime = t;
      endStr = options.olderThanDate.split('T')[0];
    }
  }

  if (options.startDate) {
    const t = parseMyanmarDateBound(options.startDate, false);
    if (t !== null) {
      startTime = t;
      startStr = options.startDate.split('T')[0];
    }
  }

  if (options.endDate) {
    const t = parseMyanmarDateBound(options.endDate, true);
    if (t !== null) {
      endTime = t;
      endStr = options.endDate.split('T')[0];
    }
  }

  if (endTime === Infinity) {
    endTime = Date.now();
    endStr = new Date(Date.now() + 6.5 * 3600 * 1000).toISOString().split('T')[0];
  }

  return { startTime, endTime, startStr, endStr };
}

/**
 * Converts sales records into clean, structured CSV rows for accounting and auditing.
 */
function mapSalesToCsvRows(salesList: Sale[]) {
  return salesList.map((sale) => {
    const itemsSummary = (sale.items || [])
      .map((item) => {
        const details = [
          item.name || 'Unnamed Item',
          `Qty: ${item.quantity || 1}`,
          item.brand ? `Brand: ${item.brand}` : '',
          item.imei ? `IMEI: ${item.imei}` : '',
          `Unit Price: ${item.unitPrice || 0}`,
          `Total: ${item.finalPrice || 0}`,
        ]
          .filter(Boolean)
          .join(', ');
        return `[${details}]`;
      })
      .join('; ');

    return {
      saleId: sale.id || '',
      invoiceNumber: sale.invoiceNumber || '',
      date: sale.date || '',
      customerName: sale.customerName || 'Walk-in Customer',
      customerPhone: sale.customerPhone || '',
      customerAddress: sale.customerAddress || '',
      itemsCount: (sale.items || []).reduce((acc, item) => acc + (item.quantity || 1), 0),
      itemsDetails: itemsSummary,
      subtotal: sale.subtotal || 0,
      discountTotal: sale.discountTotal || 0,
      taxTotal: sale.taxTotal || 0,
      grandTotal: sale.grandTotal || 0,
      paymentMethod: sale.paymentMethod || 'cash',
      amountPaid: sale.amountPaid || 0,
      balanceDue: sale.balanceDue || 0,
      soldBy: (sale as any).soldBy || (sale as any).cashierName || 'Staff',
      status: (sale as any).status || 'completed',
      notes: sale.notes || '',
    };
  });
}

/**
 * Core Data Archiving & Cleanup Engine:
 * 1. Fetches sales records from Firestore matching date range criteria.
 * 2. If previewOnly = true, returns matching records summary without modifying anything.
 * 3. Serializes the records to RFC-compliant CSV format.
 * 4. Uploads CSV file to Firebase Cloud Storage under `archives/sales/archive_YYYY_MM_DD.csv`.
 * 5. ONLY after confirmed successful storage upload, deletes matching docs from Firestore via batched writes.
 * 6. Returns download URL, path, deleted IDs, and metadata.
 */
export async function archiveSalesData(options: ArchiveRequestOptions): Promise<ArchiveResult> {
  // 1. Authenticate with Firebase services
  await ensureAuth();

  const { startTime, endTime, startStr, endStr } = parseDateBounds(options);

  console.log(`[ArchiveService] Querying sales to archive from ${startStr || 'earliest'} to ${endStr}...`);

  // 2. Query only sales within the target date window using Firestore's built-in single-field `date` index.
  // Pad bounds by ±1 day so UTC ISO strings and YYYY-MM-DD strings across Myanmar Time (UTC+6:30) are never missed,
  // then apply exact millisecond MMT filtering below.
  const salesColRef = collection(db, 'sales');
  const constraints: QueryConstraint[] = [];
  if (startTime > 0) {
    const startBound = new Date(Math.max(0, startTime - 24 * 3600 * 1000)).toISOString().slice(0, 10);
    constraints.push(where('date', '>=', startBound));
  }
  if (Number.isFinite(endTime)) {
    const endBound = new Date(endTime + 24 * 3600 * 1000).toISOString();
    constraints.push(where('date', '<=', endBound));
  }

  const salesQuery = constraints.length > 0 ? query(salesColRef, ...constraints) : salesColRef;
  const snapshot = await getDocs(salesQuery);

  const matchingDocs: Array<{ id: string; ref: any; data: Sale; timestamp: number }> = [];
  const legacyArchivedDocs: Array<{ id: string; ref: any; data: Sale; archiveStoragePath: string }> = [];

  snapshot.forEach((docSnap) => {
    const data = docSnap.data() as Sale;
    const ts = extractTimestamp(data.date || (data as any).createdAt);
    if (ts === null || ts < startTime || ts > endTime) {
      return;
    }

    if ((data as any).archived === true) {
      const existingPath = typeof (data as any).archiveStoragePath === 'string'
        ? (data as any).archiveStoragePath.trim()
        : '';
      if (existingPath.length > 0) {
        legacyArchivedDocs.push({
          id: docSnap.id,
          ref: docSnap.ref,
          data: { ...data, id: docSnap.id },
          archiveStoragePath: existingPath,
        });
      }
      return;
    }

    if ((data as any).status === 'voided') {
      return;
    }

    matchingDocs.push({
      id: docSnap.id,
      ref: docSnap.ref,
      data: { ...data, id: docSnap.id },
      timestamp: ts,
    });
  });

  // Sort chronological
  matchingDocs.sort((a, b) => a.timestamp - b.timestamp);

  const count = matchingDocs.length;
  const legacyCount = legacyArchivedDocs.length;
  console.log(`[ArchiveService] Found ${count} matching active sales records (and ${legacyCount} legacy soft-archived duplicates) for archiving.`);

  if (count === 0 && legacyCount === 0) {
    return {
      success: true,
      message: `No sales records found within the selected date range (${startStr || 'Beginning'} to ${endStr}).`,
      count: 0,
      dateRange: {
        startDate: startStr || 'Beginning',
        endDate: endStr,
      },
    };
  }

  const totalGrandTotal = matchingDocs.reduce((sum, item) => sum + (item.data.grandTotal || 0), 0);
  const earliestDate = matchingDocs[0]?.data.date || '';
  const latestDate = matchingDocs[matchingDocs.length - 1]?.data.date || '';

  // 3. Handle preview-only requests
  if (options.previewOnly) {
    if (count === 0 && legacyCount > 0) {
      return {
        success: true,
        message: `Found 0 active sales records, plus ${legacyCount} previously archived duplicate documents in Firestore ready to be purged.`,
        count: 0,
        purgedLegacyCount: legacyCount,
        dateRange: {
          startDate: startStr || 'Beginning',
          endDate: endStr,
        },
      };
    }

    return {
      success: true,
      message: `Found ${count} sales records ready for archiving and cleanup.`,
      count,
      ...(legacyCount > 0 ? { purgedLegacyCount: legacyCount } : {}),
      dateRange: {
        startDate: startStr || earliestDate.split('T')[0] || 'Beginning',
        endDate: endStr || latestDate.split('T')[0] || 'Present',
      },
      preview: {
        totalGrandTotal,
        sampleInvoices: matchingDocs.slice(0, 5).map((m) => m.data.invoiceNumber || m.id),
        earliestDate,
        latestDate,
      },
    };
  }

  const now = new Date();
  const archivedAtIso = now.toISOString();
  let storagePath = '';
  let downloadUrl = '';
  let fileSizeBytes = 0;

  if (count > 0) {
    // 4. Convert sales data into structured CSV format using json2csv
    const csvRows = mapSalesToCsvRows(matchingDocs.map((m) => m.data));

    const csvFields = [
      { label: 'Sale ID', value: 'saleId' },
      { label: 'Invoice Number', value: 'invoiceNumber' },
      { label: 'Date', value: 'date' },
      { label: 'Customer Name', value: 'customerName' },
      { label: 'Customer Phone', value: 'customerPhone' },
      { label: 'Customer Address', value: 'customerAddress' },
      { label: 'Items Count', value: 'itemsCount' },
      { label: 'Item Details', value: 'itemsDetails' },
      { label: 'Subtotal (Ks)', value: 'subtotal' },
      { label: 'Discount Total (Ks)', value: 'discountTotal' },
      { label: 'Tax Total (Ks)', value: 'taxTotal' },
      { label: 'Grand Total (Ks)', value: 'grandTotal' },
      { label: 'Payment Method', value: 'paymentMethod' },
      { label: 'Amount Paid (Ks)', value: 'amountPaid' },
      { label: 'Balance Due (Ks)', value: 'balanceDue' },
      { label: 'Cashier / Staff', value: 'soldBy' },
      { label: 'Status', value: 'status' },
      { label: 'Notes', value: 'notes' },
    ];

    const parser = new Parser({ fields: csvFields });
    const csvContent = parser.parse(csvRows);
    fileSizeBytes = Buffer.byteLength(csvContent, 'utf8');

    // 5. Build Cloud Storage file path: `archives/sales/archive_YYYY_MM_DD_timestamp.csv`
    const dateSuffix = now.toISOString().slice(0, 10).replace(/-/g, '_');
    const timestampSuffix = Date.now();
    storagePath = `archives/sales/archive_${dateSuffix}_${timestampSuffix}.csv`;
    const storageRef = ref(storage, storagePath);

    console.log(`[ArchiveService] Uploading CSV archive (${(fileSizeBytes / 1024).toFixed(1)} KB) to ${storagePath}...`);

    try {
      const uploadResult = await uploadString(storageRef, csvContent, 'raw', {
        contentType: 'text/csv; charset=utf-8',
        customMetadata: {
          archivedCount: String(count),
          dateRangeStart: startStr || 'Beginning',
          dateRangeEnd: endStr,
          totalRevenue: String(totalGrandTotal),
          archivedAt: archivedAtIso,
        },
      });

      downloadUrl = await getDownloadURL(uploadResult.ref);
      console.log(`[ArchiveService] CSV archive successfully uploaded to Cloud Storage! Download URL: ${downloadUrl}`);
    } catch (uploadError: any) {
      console.error(`[ArchiveService] CRITICAL: Failed to upload CSV archive to Firebase Cloud Storage.`, uploadError);
      // CRITICAL SAFETY INVARIANT: Abort immediately, NEVER delete Firestore documents if upload fails!
      throw new Error(
        `Failed to upload CSV archive to Firebase Cloud Storage (${uploadError?.message || 'Upload error'}). ` +
        `Firestore database documents were NOT deleted to protect your data.`
      );
    }
  }

  // 6. ONLY AFTER SUCCESSFUL STORAGE UPLOAD: Atomically write compact archive verification receipt & DELETE /sales/{id}
  const BATCH_SIZE = 200; // 2 ops per item (compact sales_archive receipt + sales doc delete) = 400 ops per batch
  const deletedIds: string[] = [];

  const purgeBatch = async (
    items: Array<{ id: string; ref: any; data: Sale; archiveStoragePath: string }>,
    label: string
  ) => {
    for (let i = 0; i < items.length; i += BATCH_SIZE) {
      const batchChunk = items.slice(i, i + BATCH_SIZE);
      const batch = writeBatch(db);

      batchChunk.forEach((item) => {
        const archiveRef = doc(db, 'sales_archive', item.id);
        batch.set(archiveRef, {
          id: item.id,
          invoiceNumber: item.data.invoiceNumber || item.id,
          date: item.data.date || '',
          grandTotal: Number(item.data.grandTotal || 0),
          status: (item.data as any).status || 'completed',
          archived: true,
          archivedAt: (item.data as any).archivedAt || archivedAtIso,
          archiveStoragePath: item.archiveStoragePath,
          purgedFromSales: true,
        }, { merge: true });

        batch.delete(item.ref);
        deletedIds.push(item.id);
      });

      try {
        await batch.commit();
      } catch (commitErr: any) {
        console.error(`[ArchiveService] Failed to delete ${label} batch from Firestore:`, commitErr);
        throw new Error(
          `CSV backup is safe in Cloud Storage (${storagePath || 'previous archive'}), ` +
          `but Firestore deletion failed (${commitErr?.message || 'Permission denied'}). ` +
          `Verify the server service account has Manager/Owner role and firestore.rules are deployed.`
        );
      }
      console.log(`[ArchiveService] Purged ${label} batch ${Math.floor(i / BATCH_SIZE) + 1} (${batchChunk.length} docs).`);
    }
  };

  if (count > 0) {
    console.log(`[ArchiveService] Storage upload verified. Purging ${count} sales documents from Firestore...`);
    await purgeBatch(
      matchingDocs.map((m) => ({
        id: m.id,
        ref: m.ref,
        data: m.data,
        archiveStoragePath: storagePath,
      })),
      'active-sales'
    );
  }

  if (legacyCount > 0) {
    console.log(`[ArchiveService] Cleaning up ${legacyCount} legacy soft-archived sales duplicates from Firestore...`);
    await purgeBatch(legacyArchivedDocs, 'legacy-archived-sales');
  }

  console.log(`[ArchiveService] Archiving completed successfully! Purged ${deletedIds.length} sales documents from Firestore.`);

  const message = count > 0
    ? `Successfully archived ${count} sales records to Cloud Storage and permanently deleted ${deletedIds.length} documents from Firestore.`
    : `Successfully purged ${legacyCount} previously archived duplicate sales documents from Firestore.`;

  return {
    success: true,
    message,
    count,
    ...(legacyCount > 0 ? { purgedLegacyCount: legacyCount } : {}),
    ...(storagePath ? { storagePath } : {}),
    ...(downloadUrl ? { downloadUrl } : {}),
    ...(fileSizeBytes > 0 ? { fileSize: fileSizeBytes } : {}),
    deletedIds,
    dateRange: {
      startDate: startStr || earliestDate.split('T')[0] || 'Beginning',
      endDate: endStr || latestDate.split('T')[0] || 'Present',
    },
    archivedAt: archivedAtIso,
  };
}

/**
 * Retrieves list of past archive files stored in Firebase Cloud Storage.
 */
export async function listArchivedFiles(): Promise<ArchiveFileInfo[]> {
  try {
    await ensureAuth();
    const folderRef = ref(storage, 'archives/sales');
    const res = await listAll(folderRef);

    const filePromises = res.items.map(async (itemRef) => {
      try {
        const [meta, url] = await Promise.all([
          getMetadata(itemRef),
          getDownloadURL(itemRef),
        ]);
        return {
          name: itemRef.name,
          fullPath: itemRef.fullPath,
          size: meta.size || 0,
          timeCreated: meta.timeCreated || new Date().toISOString(),
          downloadUrl: url,
        };
      } catch (e) {
        console.warn(`[ArchiveService] Could not fetch metadata for ${itemRef.name}:`, e);
        return null;
      }
    });

    const results = await Promise.all(filePromises);
    const valid = results.filter((f): f is ArchiveFileInfo => f !== null);
    // Sort newest created first
    valid.sort((a, b) => new Date(b.timeCreated).getTime() - new Date(a.timeCreated).getTime());
    return valid;
  } catch (err: any) {
    console.error('[ArchiveService] Failed to list archived files from Cloud Storage:', err);
    return [];
  }
}
