import fs from 'fs';
import path from 'path';
import PDFDocument from 'pdfkit';
import type { ShopSettings } from '../src/types';

export interface GeneratePdfResult {
  buffer: Buffer;
  filename: string;
  reportName: string;
}

const FONT_REGULAR_NAME = 'NotoSansMyanmar';
const FONT_BOLD_NAME = 'NotoSansMyanmar-Bold';

function resolveFontPath(fileName: string): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'server', 'fonts', fileName),
    path.resolve(__dirname, 'fonts', fileName),
    path.resolve(__dirname, '..', 'server', 'fonts', fileName),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

interface ResolvedFonts {
  regular: string;
  bold: string;
}

function registerReportFonts(doc: PDFKit.PDFDocument): ResolvedFonts {
  const regularPath = resolveFontPath('NotoSansMyanmar-Regular.ttf');
  const boldPath = resolveFontPath('NotoSansMyanmar-Bold.ttf');

  let regular = 'Helvetica';
  let bold = 'Helvetica-Bold';

  if (regularPath) {
    try {
      doc.registerFont(FONT_REGULAR_NAME, regularPath);
      regular = FONT_REGULAR_NAME;
    } catch (err) {
      console.warn('[ReportPdfGenerator] Could not register NotoSansMyanmar-Regular.ttf:', err);
    }
  }

  if (boldPath) {
    try {
      doc.registerFont(FONT_BOLD_NAME, boldPath);
      bold = FONT_BOLD_NAME;
    } catch (err) {
      console.warn('[ReportPdfGenerator] Could not register NotoSansMyanmar-Bold.ttf:', err);
      bold = regular;
    }
  } else if (regular === FONT_REGULAR_NAME) {
    bold = FONT_REGULAR_NAME;
  }

  return { regular, bold };
}

function formatNumber(num: number): string {
  return (num || 0).toLocaleString('en-US');
}

function formatCurrency(amount: number, currency = 'Ks'): string {
  return `${formatNumber(Math.round(amount))} ${currency}`;
}

function formatMyanmarTimestamp(): string {
  const mmtMs = Date.now() + 6.5 * 60 * 60 * 1000;
  return `${new Date(mmtMs).toISOString().replace('T', ' ').slice(0, 19)} MMT`;
}

function createPdfBuffer(buildFn: (doc: PDFKit.PDFDocument, fonts: ResolvedFonts) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'portrait',
      margins: { top: 36, bottom: 40, left: 36, right: 36 },
      bufferPages: true,
      autoFirstPage: true,
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', (err: Error) => reject(err));

    try {
      const fonts = registerReportFonts(doc);
      doc.font(fonts.regular);
      buildFn(doc, fonts);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

const PAGE_MARGIN = 36; // ~12.7mm
const FOOTER_SAFE_Y = 786; // A4 height is 841.89pt

/**
 * Draws the professional executive header onto the PDFKit document.
 * Returns the next available Y coordinate below the header.
 */
function drawHeader(
  doc: PDFKit.PDFDocument,
  fonts: ResolvedFonts,
  settings: ShopSettings | undefined,
  title: string,
  subtitle: string,
  badgeText: string,
  badgeHex = '#4F46E5'
): number {
  const pageWidth = doc.page.width;
  const shopName = settings?.shopName || 'Win Mobile & Gadgets';
  const shopTagline = settings?.tagline || 'Point of Sale & Inventory Management ERP';
  const phone = settings?.phone || '';

  // Top Dark Bar
  doc.save();
  doc.rect(0, 0, pageWidth, 66).fill('#0F172A');
  // Colored Accent Stripe
  doc.rect(0, 66, pageWidth, 4).fill(badgeHex);

  // Shop Name (preserves Burmese casing naturally; uppercase only if ASCII-only)
  const displayShopName = /^[\x00-\x7F]+$/.test(shopName) ? shopName.toUpperCase() : shopName;
  doc
    .font(fonts.bold)
    .fontSize(13)
    .fillColor('#FFFFFF')
    .text(displayShopName, PAGE_MARGIN, 16, {
      width: pageWidth - PAGE_MARGIN * 2 - 170,
      lineBreak: false,
      ellipsis: true,
    });

  // Tagline
  doc
    .font(fonts.regular)
    .fontSize(8)
    .fillColor('#94A3B8')
    .text(shopTagline, PAGE_MARGIN, 38, {
      width: pageWidth - PAGE_MARGIN * 2 - 170,
      lineBreak: false,
      ellipsis: true,
    });

  // Right-aligned contact & generation time
  const rightColWidth = 170;
  const rightColX = pageWidth - PAGE_MARGIN - rightColWidth;
  doc.font(fonts.regular).fontSize(7.5).fillColor('#CBD5E1');
  if (phone) {
    doc.text(`Tel: ${phone}`, rightColX, 18, {
      width: rightColWidth,
      align: 'right',
      lineBreak: false,
    });
  }
  doc.text(`Generated: ${formatMyanmarTimestamp()}`, rightColX, 38, {
    width: rightColWidth,
    align: 'right',
    lineBreak: false,
  });

  // Badge Pill on the right below banner
  doc.font(fonts.bold).fontSize(7.5);
  const badgePaddingX = 10;
  const badgeWidth = Math.max(78, doc.widthOfString(badgeText) + badgePaddingX * 2);
  const badgeX = pageWidth - PAGE_MARGIN - badgeWidth;
  const badgeY = 82;
  doc.roundedRect(badgeX, badgeY, badgeWidth, 18, 4).fill(badgeHex);
  doc
    .fillColor('#FFFFFF')
    .text(badgeText, badgeX, badgeY + 4, {
      width: badgeWidth,
      align: 'center',
      lineBreak: false,
    });

  // Document Title & Subtitle
  const titleMaxWidth = pageWidth - PAGE_MARGIN * 2 - badgeWidth - 12;
  doc
    .font(fonts.bold)
    .fontSize(13)
    .fillColor('#0F172A')
    .text(title, PAGE_MARGIN, 80, {
      width: titleMaxWidth,
      lineBreak: false,
      ellipsis: true,
    });

  doc
    .font(fonts.regular)
    .fontSize(8.5)
    .fillColor('#64748B')
    .text(subtitle, PAGE_MARGIN, 100, {
      width: pageWidth - PAGE_MARGIN * 2,
      lineBreak: false,
      ellipsis: true,
    });

  doc.restore();
  return 122;
}

/**
 * Draws KPI Stat Cards in a single horizontal row and returns the next Y position.
 */
function drawKpiCards(
  doc: PDFKit.PDFDocument,
  fonts: ResolvedFonts,
  startY: number,
  kpis: Array<{ label: string; value: string; color: string }>
): number {
  if (!kpis.length) return startY;
  const contentWidth = doc.page.width - PAGE_MARGIN * 2;
  const gap = 8;
  const count = kpis.length;
  const cardWidth = (contentWidth - gap * (count - 1)) / count;
  const cardHeight = 42;

  kpis.forEach((kpi, idx) => {
    const x = PAGE_MARGIN + idx * (cardWidth + gap);
    doc.save();
    doc.roundedRect(x, startY, cardWidth, cardHeight, 4).fillAndStroke('#F8FAFC', '#E2E8F0');

    doc
      .font(fonts.bold)
      .fontSize(6.5)
      .fillColor('#64748B')
      .text(kpi.label, x + 8, startY + 7, {
        width: cardWidth - 16,
        lineBreak: false,
        ellipsis: true,
      });

    doc
      .font(fonts.bold)
      .fontSize(9.5)
      .fillColor(kpi.color)
      .text(kpi.value, x + 8, startY + 21, {
        width: cardWidth - 16,
        lineBreak: false,
        ellipsis: true,
      });
    doc.restore();
  });

  return startY + cardHeight + 14;
}

interface TableColumn {
  header: string;
  width: number;
  align?: 'left' | 'center' | 'right';
  bold?: boolean;
}

interface RowStyle {
  fillColor?: string;
  textColor?: string;
  bold?: boolean;
}

interface DrawTableOptions {
  startY: number;
  columns: TableColumn[];
  rows: string[][];
  headerBg?: string;
  fontSize?: number;
  headerFontSize?: number;
  cellPadX?: number;
  cellPadY?: number;
  striped?: boolean;
  bordered?: boolean;
  getRowStyle?: (row: string[], rowIndex: number) => RowStyle | undefined;
}

/**
 * Draws a multi-page table with Myanmar Unicode wrapping, proper line heights,
 * and automatic header repetition on page breaks.
 */
function drawTable(
  doc: PDFKit.PDFDocument,
  fonts: ResolvedFonts,
  opts: DrawTableOptions
): number {
  const {
    columns,
    rows,
    headerBg = '#1E293B',
    fontSize = 8,
    headerFontSize = 8,
    cellPadX = 6,
    cellPadY = 5,
    striped = true,
    bordered = false,
    getRowStyle,
  } = opts;

  const totalWidth = columns.reduce((sum, c) => sum + c.width, 0);
  let y = opts.startY;

  const renderHeaderRow = () => {
    doc.font(fonts.bold).fontSize(headerFontSize);
    let maxHeaderH = 14;
    columns.forEach((col) => {
      const h = doc.heightOfString(col.header, { width: Math.max(10, col.width - cellPadX * 2) });
      if (h > maxHeaderH) maxHeaderH = h;
    });
    const headerHeight = maxHeaderH + cellPadY * 2;

    doc.save();
    doc.rect(PAGE_MARGIN, y, totalWidth, headerHeight).fill(headerBg);

    let x = PAGE_MARGIN;
    columns.forEach((col) => {
      doc
        .font(fonts.bold)
        .fontSize(headerFontSize)
        .fillColor('#FFFFFF')
        .text(col.header, x + cellPadX, y + cellPadY, {
          width: Math.max(10, col.width - cellPadX * 2),
          align: col.align || 'left',
        });
      x += col.width;
    });
    doc.restore();
    y += headerHeight;
  };

  renderHeaderRow();

  rows.forEach((row, rowIndex) => {
    const customStyle = getRowStyle ? getRowStyle(row, rowIndex) : undefined;
    const isRowBold = Boolean(customStyle?.bold);

    // Measure tallest cell in this row
    let maxTextHeight = fontSize + 4;
    columns.forEach((col, colIdx) => {
      const text = String(row[colIdx] ?? '');
      const useBold = isRowBold || Boolean(col.bold);
      doc.font(useBold ? fonts.bold : fonts.regular).fontSize(fontSize);
      const h = doc.heightOfString(text, {
        width: Math.max(10, col.width - cellPadX * 2),
      });
      if (h > maxTextHeight) maxTextHeight = h;
    });

    const rowHeight = Math.max(18, maxTextHeight + cellPadY * 2);

    // Page break if needed
    if (y + rowHeight > FOOTER_SAFE_Y) {
      doc.addPage();
      y = PAGE_MARGIN;
      renderHeaderRow();
    }

    const rowFill =
      customStyle?.fillColor ||
      (striped && rowIndex % 2 === 1 ? '#F8FAFC' : '#FFFFFF');
    const rowTextColor = customStyle?.textColor || '#1E293B';

    doc.save();
    doc.rect(PAGE_MARGIN, y, totalWidth, rowHeight).fill(rowFill);

    if (bordered) {
      doc.lineWidth(0.5).strokeColor('#E2E8F0').rect(PAGE_MARGIN, y, totalWidth, rowHeight).stroke();
    } else {
      doc
        .lineWidth(0.5)
        .strokeColor('#E2E8F0')
        .moveTo(PAGE_MARGIN, y + rowHeight)
        .lineTo(PAGE_MARGIN + totalWidth, y + rowHeight)
        .stroke();
    }

    let x = PAGE_MARGIN;
    columns.forEach((col, colIdx) => {
      const text = String(row[colIdx] ?? '');
      const useBold = isRowBold || Boolean(col.bold);
      if (bordered && colIdx > 0) {
        doc
          .lineWidth(0.5)
          .strokeColor('#E2E8F0')
          .moveTo(x, y)
          .lineTo(x, y + rowHeight)
          .stroke();
      }
      doc
        .font(useBold ? fonts.bold : fonts.regular)
        .fontSize(fontSize)
        .fillColor(rowTextColor)
        .text(text, x + cellPadX, y + cellPadY, {
          width: Math.max(10, col.width - cellPadX * 2),
          align: col.align || 'left',
        });
      x += col.width;
    });

    doc.restore();
    y += rowHeight;
  });

  return y + 12;
}

/**
 * Draws running footers and page numbers across all buffered pages.
 */
function drawFooter(
  doc: PDFKit.PDFDocument,
  fonts: ResolvedFonts,
  settings: ShopSettings | undefined,
  docTitle: string
) {
  const range = doc.bufferedPageRange();
  const pageCount = range.count;
  const shopName = settings?.shopName || 'Win Mobile & Gadgets';

  for (let i = range.start; i < range.start + pageCount; i++) {
    doc.switchToPage(i);
    const pageWidth = doc.page.width;
    const pageHeight = doc.page.height;
    const lineY = pageHeight - 36;
    const textY = pageHeight - 28;

    doc.save();
    doc
      .lineWidth(0.6)
      .strokeColor('#E2E8F0')
      .moveTo(PAGE_MARGIN, lineY)
      .lineTo(pageWidth - PAGE_MARGIN, lineY)
      .stroke();

    doc
      .font(fonts.regular)
      .fontSize(7.5)
      .fillColor('#94A3B8')
      .text(`${shopName} • ${docTitle} • Confidential Internal Record`, PAGE_MARGIN, textY, {
        width: pageWidth - PAGE_MARGIN * 2 - 90,
        lineBreak: false,
        ellipsis: true,
      });

    doc.text(`Page ${i - range.start + 1} of ${pageCount}`, pageWidth - PAGE_MARGIN - 90, textY, {
      width: 90,
      align: 'right',
      lineBreak: false,
    });
    doc.restore();
  }
}

/**
 * Generates Daily Statement of Profit & Loss PDF Buffer (with full Myanmar Unicode support)
 */
export async function generateDailyProfitStatementPdf(reportResult: any): Promise<Buffer> {
  return createPdfBuffer((doc, fonts) => {
    const { data, reportName = 'Daily Statement of Profit and Loss' } = reportResult;
    const selectedDate = data?.selectedDate || new Date().toISOString().slice(0, 10);
    const displayFormattedDate = data?.displayFormattedDate || selectedDate;
    const financials = data?.dailyFinancials || {};
    const expenses: any[] = data?.dailyExpenses || [];
    const settings = data?.settings;
    const currency = settings?.currencySymbol || 'Ks';
    const contentWidth = doc.page.width - PAGE_MARGIN * 2;

    let currentY = drawHeader(
      doc,
      fonts,
      settings,
      'DAILY STATEMENT OF PROFIT & LOSS',
      `Settlement Date: ${displayFormattedDate} (${selectedDate}) • Store Management Report`,
      'OFFICIAL P&L AUDIT',
      '#10B981'
    );

    currentY = drawKpiCards(doc, fonts, currentY, [
      { label: 'GROSS REVENUE', value: formatCurrency(financials.grossRevenue || 0, currency), color: '#10B981' },
      { label: 'COGS (STOCK COST)', value: formatCurrency(financials.totalCogs || 0, currency), color: '#EF4444' },
      { label: 'GROSS PROFIT', value: formatCurrency(financials.grossProfit || 0, currency), color: '#3B82F6' },
      { label: 'NET PROFIT', value: formatCurrency(financials.netOperatingProfit || 0, currency), color: '#9333EA' },
    ]);

    const statementRows: string[][] = [
      ['1. OPERATING SALES REVENUE', ''],
      ['    Gross POS Counter Sales (Completed Invoices)', formatCurrency(financials.grossRevenue || 0, currency)],
      ['    Less: Promotional & Store Discounts Given', `(${formatCurrency(financials.totalDiscountsGiven || 0, currency)})`],
      ['    Less: Customer Refunds & Returns', `(${formatCurrency(financials.totalRefundsAmount || 0, currency)})`],
      ['    NET SALES REVENUE', formatCurrency(financials.netSalesRevenue || 0, currency)],
      ['2. COST OF GOODS SOLD (COGS)', ''],
      [
        `    Direct Inventory Acquisition Cost (${financials.serializedPhoneUnits || 0} phones, ${financials.accessoryUnits || 0} accessories)`,
        `(${formatCurrency(financials.totalCogs || 0, currency)})`,
      ],
      ['    TOTAL COST OF GOODS SOLD', `(${formatCurrency(financials.totalCogs || 0, currency)})`],
      ['3. DAILY GROSS PROFIT', ''],
      [
        `    Gross Margin: ${(financials.overallGrossMargin || 0).toFixed(1)}% | Markup: ${(financials.overallMarkupPercent || 0).toFixed(1)}%`,
        formatCurrency(financials.grossProfit || 0, currency),
      ],
      ['4. OPERATING EXPENSES & DISBURSEMENTS', ''],
    ];

    if (expenses.length === 0) {
      statementRows.push(['    No operating expenses logged for this settlement period', `0 ${currency}`]);
    } else {
      expenses.forEach((e) => {
        const titleStr = String(e.title || e.description || 'Expense').trim();
        const voucherStr = e.voucherNumber ? ` (${e.voucherNumber})` : '';
        statementRows.push([`    ${titleStr}${voucherStr}`, `(${formatCurrency(e.amount || 0, currency)})`]);
      });
    }

    statementRows.push([
      '    TOTAL OPERATIONAL DISBURSEMENTS',
      `(${formatCurrency(financials.operatingExpensesTotal || 0, currency)})`,
    ]);

    statementRows.push([
      '5. NET DAILY OPERATING PROFIT',
      formatCurrency(financials.netOperatingProfit || 0, currency),
    ]);

    currentY = drawTable(doc, fonts, {
      startY: currentY,
      columns: [
        { header: 'Financial Statement Line Item', width: contentWidth - 150, align: 'left' },
        { header: 'Amount', width: 150, align: 'right', bold: true },
      ],
      rows: statementRows,
      headerBg: '#1E293B',
      fontSize: 8,
      headerFontSize: 8.5,
      striped: true,
      getRowStyle: (row) => {
        const rawText = row[0] || '';
        if (rawText.includes('NET DAILY OPERATING PROFIT')) {
          return { fillColor: '#DCFCE7', textColor: '#166534', bold: true };
        }
        if (/^[1-5]\./.test(rawText)) {
          return { fillColor: '#F1F5F9', textColor: '#0F172A', bold: true };
        }
        if (
          rawText.includes('NET SALES REVENUE') ||
          rawText.includes('TOTAL COST OF GOODS SOLD') ||
          rawText.includes('TOTAL OPERATIONAL DISBURSEMENTS')
        ) {
          return { bold: true, textColor: '#0F172A' };
        }
        return undefined;
      },
    });

    // Category Breakdown Table if available
    const categoryRows = financials.categoryRows || [];
    if (categoryRows.length > 0) {
      if (currentY > FOOTER_SAFE_Y - 90) {
        doc.addPage();
        currentY = PAGE_MARGIN;
      }

      doc
        .font(fonts.bold)
        .fontSize(9.5)
        .fillColor('#0F172A')
        .text('CATEGORY PERFORMANCE BREAKDOWN', PAGE_MARGIN, currentY);
      currentY += 16;

      currentY = drawTable(doc, fonts, {
        startY: currentY,
        columns: [
          { header: 'Category', width: contentWidth - 360, align: 'left' },
          { header: 'Units', width: 45, align: 'center' },
          { header: 'Revenue', width: 85, align: 'right' },
          { header: 'Stock Cost', width: 85, align: 'right' },
          { header: 'Gross Profit', width: 85, align: 'right' },
          { header: 'Margin %', width: 60, align: 'right' },
        ],
        rows: categoryRows.map((c: any) => [
          String(c.name || 'General'),
          String(c.units || 0),
          formatCurrency(c.revenue || 0, currency),
          formatCurrency(c.cogs || 0, currency),
          formatCurrency(c.profit || 0, currency),
          `${(c.margin || 0).toFixed(1)}%`,
        ]),
        headerBg: '#475569',
        fontSize: 7.5,
        headerFontSize: 7.5,
        striped: false,
        bordered: true,
      });
    }

    // Sign-off verification block
    if (currentY > FOOTER_SAFE_Y - 60) {
      doc.addPage();
      currentY = PAGE_MARGIN + 20;
    }

    const sigLineY = currentY + 28;
    doc.save();
    doc.lineWidth(0.75).strokeColor('#CBD5E1');
    doc.moveTo(PAGE_MARGIN, sigLineY).lineTo(PAGE_MARGIN + 170, sigLineY).stroke();
    doc
      .moveTo(doc.page.width - PAGE_MARGIN - 170, sigLineY)
      .lineTo(doc.page.width - PAGE_MARGIN, sigLineY)
      .stroke();

    doc.font(fonts.bold).fontSize(7.5).fillColor('#475569');
    doc.text('Prepared By (Store POS / Cashier)', PAGE_MARGIN, sigLineY + 6, { width: 180 });
    doc.text('Store Owner / Executive Sign-off', doc.page.width - PAGE_MARGIN - 170, sigLineY + 6, {
      width: 170,
    });
    doc.restore();

    drawFooter(doc, fonts, settings, reportName);
  });
}

/**
 * Generates Annual Profit Statement PDF Buffer (with full Myanmar Unicode support)
 */
export async function generateAnnualProfitStatementPdf(reportResult: any): Promise<Buffer> {
  return createPdfBuffer((doc, fonts) => {
    const { data, reportName = 'Annual Statement of Profit and Loss' } = reportResult;
    const selectedYear = data?.selectedYear || new Date().getFullYear();
    const summary = data?.annualSummary || {};
    const months: any[] = data?.months || [];
    const settings = data?.settings;
    const currency = settings?.currencySymbol || 'Ks';
    const contentWidth = doc.page.width - PAGE_MARGIN * 2;

    let currentY = drawHeader(
      doc,
      fonts,
      settings,
      `ANNUAL STATEMENT OF PROFIT & LOSS (${selectedYear})`,
      'Fiscal Year Performance & Multi-Month Audit • Store Management Report',
      'ANNUAL AUDIT',
      '#4F46E5'
    );

    currentY = drawKpiCards(doc, fonts, currentY, [
      { label: 'ANNUAL REVENUE', value: formatCurrency(summary.grossSalesRevenue || 0, currency), color: '#10B981' },
      { label: 'TOTAL COGS', value: formatCurrency(summary.totalCogs || 0, currency), color: '#EF4444' },
      { label: 'GROSS PROFIT', value: formatCurrency(summary.grossProfit || 0, currency), color: '#3B82F6' },
      { label: 'NET PROFIT', value: formatCurrency(summary.netOperatingProfit || 0, currency), color: '#9333EA' },
    ]);

    const numColW = Math.floor((contentWidth - 135) / 5);
    const monthColW = contentWidth - 75 - numColW * 5;

    drawTable(doc, fonts, {
      startY: currentY,
      columns: [
        { header: 'Month', width: monthColW, align: 'left' },
        { header: 'Orders', width: 37, align: 'center' },
        { header: 'Units', width: 38, align: 'center' },
        { header: 'Revenue', width: numColW, align: 'right' },
        { header: 'Stock Cost', width: numColW, align: 'right' },
        { header: 'Gross Profit', width: numColW, align: 'right' },
        { header: 'Expenses', width: numColW, align: 'right' },
        { header: 'Net Profit', width: numColW, align: 'right', bold: true },
      ],
      rows: months.map((m: any) => [
        String(m.monthName || ''),
        String(m.ordersCount || 0),
        String(m.unitsSold || 0),
        formatCurrency(m.grossRevenue || 0, currency),
        formatCurrency(m.cogs || 0, currency),
        formatCurrency(m.grossProfit || 0, currency),
        formatCurrency(m.operatingExpenses || 0, currency),
        formatCurrency(m.netOperatingProfit || 0, currency),
      ]),
      headerBg: '#1E293B',
      fontSize: 7,
      headerFontSize: 7.5,
      cellPadX: 4,
      cellPadY: 5,
      striped: true,
    });

    drawFooter(doc, fonts, settings, reportName);
  });
}

/**
 * Generates Tabular POS Audit Report (Z-Report, Stock Aging, Dead Stock, IMEI Lifecycle, etc.)
 */
export async function generateGenericAuditPdf(reportResult: any): Promise<Buffer> {
  return createPdfBuffer((doc, fonts) => {
    const opt = reportResult.exportPdfOptions || {};
    const settings = reportResult.data?.settings;
    const title = String(opt.title || reportResult.reportName || 'POS AUDIT REPORT');
    const subtitle = String(opt.subtitle || `Generated: ${new Date().toISOString().slice(0, 10)}`);
    const contentWidth = doc.page.width - PAGE_MARGIN * 2;

    let currentY = drawHeader(doc, fonts, settings, title, subtitle, 'OFFICIAL AUDIT', '#3B82F6');

    if (opt.summaryMetrics && Array.isArray(opt.summaryMetrics) && opt.summaryMetrics.length > 0) {
      // Chunk summary cards to max 4 per row so text stays readable
      const metrics: any[] = opt.summaryMetrics;
      for (let i = 0; i < metrics.length; i += 4) {
        const chunk = metrics.slice(i, i + 4).map((m: any) => ({
          label: String(m.label || '').toUpperCase(),
          value: String(m.value ?? ''),
          color: '#0F172A',
        }));
        currentY = drawKpiCards(doc, fonts, currentY, chunk);
      }
    }

    if (opt.headers && Array.isArray(opt.headers) && opt.rows && Array.isArray(opt.rows)) {
      const headers: string[] = opt.headers.map((h: any) => String(h ?? ''));
      const colCount = Math.max(1, headers.length);
      const colWidth = contentWidth / colCount;

      const columns: TableColumn[] = headers.map((h, idx) => ({
        header: h,
        width: colWidth,
        align:
          idx > 0 && /(amount|price|cost|profit|revenue|total|qty|units|stock|margin|%|balance|value)/i.test(h)
            ? 'right'
            : 'left',
      }));

      const stringRows: string[][] = opt.rows.map((r: any) =>
        Array.isArray(r) ? r.map((cell: any) => String(cell ?? '')) : [String(r ?? '')]
      );

      drawTable(doc, fonts, {
        startY: currentY,
        columns,
        rows: stringRows,
        headerBg: '#0F172A',
        fontSize: 7.5,
        headerFontSize: 8,
        striped: false,
        bordered: true,
      });
    }

    drawFooter(doc, fonts, settings, title);
  });
}

/**
 * Main dispatcher to render any report into a PDF Buffer (with Myanmar Unicode font shaping)
 */
export async function generateServerReportPdf(reportResult: any): Promise<GeneratePdfResult> {
  const reportType = reportResult.reportType || 'daily_profit_statement';
  const rawDate =
    reportResult.date ||
    reportResult.data?.selectedDate ||
    reportResult.data?.selectedYear ||
    new Date().toISOString().slice(0, 10);
  const cleanDate = String(rawDate).replace(/[^0-9-]/g, '');
  const reportName = reportResult.reportName || 'POS Financial Report';
  const filename = `${reportType}_${cleanDate}.pdf`;

  let buffer: Buffer;
  if (reportResult.exportPdfOptions) {
    buffer = await generateGenericAuditPdf(reportResult);
  } else if (reportType.startsWith('annual_')) {
    buffer = await generateAnnualProfitStatementPdf(reportResult);
  } else {
    buffer = await generateDailyProfitStatementPdf(reportResult);
  }

  return {
    buffer,
    filename,
    reportName,
  };
}
