import { inflateSync } from "node:zlib";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import type { Order } from "@/lib/db/schema";
import {
  buildInvoiceLineItems,
  computeInvoiceTax,
  formatInvoiceNumber,
  generateInvoicePdf,
  invoicePrefixForTenant,
  regionCodeFromPostal,
  requireAgentEmail,
  resolveInvoiceSettings,
  resolveInvoiceSiteUrl,
  type InvoicePdfData,
} from "@/lib/invoices";
import type { Tenant } from "@/lib/tenant-schema";

const tenant = {
  id: "ten_silent",
  slug: "silentshutter",
  studioName: "Silent Shutter",
  photographerName: "Eric Guan",
  email: "ericguan.photo@gmail.com",
  phone: "(514) 839-2120",
  siteUrl: "https://silentshutter.studiofront.ca/",
  theme: { accent: "#2f5d50" },
  invoice: {
    prefix: "SS",
    businessName: "Silent Shutter",
    businessEmail: "ericguan.photo@gmail.com",
    businessPhone: "(514) 839-2120",
    businessAddressLines: [],
    gstNumber: null,
    qstNumber: null,
    pricesTaxInclusive: true,
  },
} as Tenant;

const order = {
  id: "ord_49R86TURCZ",
  tenantId: "ten_silent",
  packageName: "2D floor plan, condo",
  priceCents: 7500,
  currency: "CAD",
  propertyAddress: "2301, rue Saint-Patrick, app. 201",
  city: "Montreal",
  postalCode: "H3K 1B3",
  agentName: "Katia Samson",
  agentEmail: "katia@katiasamson.com",
  agentPhone: "514-939-3163",
  brokerage: "Groupe Immobilier Katia Samson",
  addOnsJson: "[]",
} as Order;

function basePdfData(
  overrides: Partial<InvoicePdfData> = {},
): InvoicePdfData {
  const items = buildInvoiceLineItems({ order, amountCents: 7500 });
  const itemsTotal = items.reduce((sum, item) => sum + item.amountCents, 0);
  return {
    number: "SS-2026-002",
    invoiceDate: "November 18, 2026",
    serviceDate: "November 16, 2026",
    businessName: "Silent Shutter",
    photographerName: "Eric Guan",
    businessEmail: "ericguan.photo@gmail.com",
    businessPhone: "(514) 839-2120",
    siteUrl: "https://silentshutter.studiofront.ca/",
    accent: "#2f5d50",
    billTo: [
      "Katia Samson",
      "Groupe Immobilier Katia Samson",
      "katia@katiasamson.com | 514-939-3163",
    ],
    property: ["2301, rue Saint-Patrick, app. 201", "Montreal, QC"],
    items,
    taxRows: [],
    taxRegistrationLines: [],
    totalLabel: "Total",
    totalCents: itemsTotal,
    currency: "CAD",
    paymentLines: [
      "Card (Visa): pay $75 through the gallery link provided to unlock and download the floor plan.",
    ],
    closingLine:
      "Thank you! For photos, floor plans, or other services for a future listing, please reach out anytime.",
    ...overrides,
  };
}

/** Inflate FlateDecode streams and decode pdf-lib hex `<...> Tj` text. */
function pdfText(pdf: Buffer) {
  const raw = pdf.toString("latin1");
  const streams: string[] = [];
  const streamRe = /stream\r?\n([\s\S]*?)endstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamRe.exec(raw)) !== null) {
    const binary = Buffer.from(match[1], "latin1");
    try {
      streams.push(inflateSync(binary).toString("latin1"));
    } catch {
      streams.push(match[1]);
    }
  }
  const decoded: string[] = [];
  for (const stream of streams) {
    const hexRe = /<([0-9A-Fa-f]+)>/g;
    let hexMatch: RegExpExecArray | null;
    while ((hexMatch = hexRe.exec(stream)) !== null) {
      decoded.push(Buffer.from(hexMatch[1], "hex").toString("utf8"));
    }
    const litRe = /\((?:\\.|[^\\)])*\)/g;
    let litMatch: RegExpExecArray | null;
    while ((litMatch = litRe.exec(stream)) !== null) {
      decoded.push(litMatch[0].slice(1, -1).replace(/\\([\\()nrt])/g, "$1"));
    }
  }
  return decoded.join("\n");
}

describe("invoice helpers", () => {
  it("uses configured prefix and Silent Shutter business name", () => {
    expect(invoicePrefixForTenant(tenant)).toBe("SS");
    const settings = resolveInvoiceSettings(tenant);
    expect(settings.businessName).toBe("Silent Shutter");
    expect(settings.registered).toBe(false);
    expect(settings.gstNumber).toBeNull();
    expect(settings.qstNumber).toBeNull();
  });

  it("formats sequential numbers", () => {
    expect(formatInvoiceNumber("SS", 2026, 1)).toBe("SS-2026-001");
    expect(formatInvoiceNumber("SS", 2026, 2)).toBe("SS-2026-002");
  });

  it("maps Montreal postal codes to QC", () => {
    expect(regionCodeFromPostal("H3K 1B3")).toBe("QC");
  });

  it("builds package rows that sum to the paid total", () => {
    const items = buildInvoiceLineItems({ order, amountCents: 7500 });
    expect(items).toEqual([
      {
        description: "2D floor plan, condo - 2301, rue Saint-Patrick, app. 201",
        amountCents: 7500,
      },
    ]);
    expect(items.reduce((sum, item) => sum + item.amountCents, 0)).toBe(7500);
  });

  it("refuses missing agent emails instead of inventing one", () => {
    expect(() =>
      requireAgentEmail({ ...order, agentEmail: "" } as Order),
    ).toThrow(/no agentEmail/);
  });

  it("refuses localhost site URLs and prefers stored production URL", () => {
    expect(
      resolveInvoiceSiteUrl({
        storedSiteUrl: "https://silentshutter.studiofront.ca",
        tenantSiteUrl: "http://ericguan.localhost:3000",
        slug: "silentshutter",
      }),
    ).toBe("https://silentshutter.studiofront.ca/");

    expect(() =>
      resolveInvoiceSiteUrl({
        storedSiteUrl: "http://ericguan.localhost:3000",
        tenantSiteUrl: "http://silentshutter.localhost:3000",
        slug: "unknownstudio",
      }),
    ).toThrow(/localhost/);
  });

  it("treats both GST and QST numbers as registered", () => {
    const settings = resolveInvoiceSettings({
      ...tenant,
      invoice: {
        ...tenant.invoice,
        gstNumber: "123456789RT0001",
        qstNumber: "1234567890TQ0001",
      },
    });
    expect(settings.registered).toBe(true);
    expect(settings.gstNumber).toBe("123456789RT0001");
    expect(settings.qstNumber).toBe("1234567890TQ0001");
  });
});

describe("computeInvoiceTax", () => {
  it("returns a plain Total with no tax rows while unregistered", () => {
    const tax = computeInvoiceTax({ itemsTotalCents: 7500 });
    expect(tax.registered).toBe(false);
    expect(tax.taxRows).toEqual([]);
    expect(tax.taxRegistrationLines).toEqual([]);
    expect(tax.totalLabel).toBe("Total");
    expect(tax.totalCents).toBe(7500);
    expect(tax.gstCents).toBe(0);
    expect(tax.qstCents).toBe(0);
  });

  it("breaks out GST 5% and QST 9.975% when tax-inclusive and registered", () => {
    const tax = computeInvoiceTax({
      itemsTotalCents: 11498,
      gstNumber: "123456789RT0001",
      qstNumber: "1234567890TQ0001",
      pricesTaxInclusive: true,
    });
    expect(tax.registered).toBe(true);
    expect(tax.totalLabel).toBe("Total (GST/QST included)");
    expect(tax.totalCents).toBe(11498);
    expect(tax.preTaxCents + tax.gstCents + tax.qstCents).toBe(11498);
    expect(tax.taxRows).toEqual([
      { description: "GST (5%)", amountCents: tax.gstCents },
      { description: "QST (9.975%)", amountCents: tax.qstCents },
    ]);
    expect(tax.taxRegistrationLines).toEqual([
      "GST: 123456789RT0001",
      "QST: 1234567890TQ0001",
    ]);
    // QST is on the price excluding GST (combined divisor 1.14975).
    expect(tax.preTaxCents).toBe(Math.round(11498 / 1.14975));
    expect(tax.gstCents).toBe(Math.round(tax.preTaxCents * 0.05));
  });

  it("adds GST and QST on top when prices are tax-exclusive", () => {
    const tax = computeInvoiceTax({
      itemsTotalCents: 10000,
      gstNumber: "123456789RT0001",
      qstNumber: "1234567890TQ0001",
      pricesTaxInclusive: false,
    });
    expect(tax.totalLabel).toBe("Total");
    expect(tax.preTaxCents).toBe(10000);
    expect(tax.gstCents).toBe(500);
    expect(tax.qstCents).toBe(998);
    expect(tax.totalCents).toBe(11498);
  });
});

describe("generateInvoicePdf", () => {
  it("renders a non-overlapping single-page A4 PDF", async () => {
    const pdf = await generateInvoicePdf(basePdfData());

    expect(pdf.byteLength).toBeGreaterThan(500);
    expect(pdf.subarray(0, 5).toString("utf8")).toBe("%PDF-");
    const loaded = await PDFDocument.load(pdf);
    expect(loaded.getPageCount()).toBe(1);
    const page = loaded.getPage(0);
    const { width, height } = page.getSize();
    expect(width).toBeCloseTo(595.28, 0);
    expect(height).toBeCloseTo(841.89, 0);
  });

  it("renders no tax rows or taxes-included wording when unregistered", async () => {
    const items = buildInvoiceLineItems({ order, amountCents: 7500 });
    const itemsTotal = items.reduce((sum, item) => sum + item.amountCents, 0);
    const tax = computeInvoiceTax({ itemsTotalCents: itemsTotal });
    const pdf = await generateInvoicePdf(
      basePdfData({
        items,
        taxRows: tax.taxRows,
        taxRegistrationLines: tax.taxRegistrationLines,
        totalLabel: tax.totalLabel,
        totalCents: tax.totalCents,
      }),
    );

    expect(tax.totalCents).toBe(itemsTotal);
    expect(tax.totalLabel).toBe("Total");
    expect(tax.taxRows).toHaveLength(0);

    const text = pdfText(pdf);
    expect(text).toContain("Total");
    expect(text).not.toContain("taxes included");
    expect(text).not.toContain("GST/QST included");
    expect(text).not.toContain("GST (5%)");
    expect(text).not.toContain("QST (9.975%)");
    expect(text).not.toContain("TPS");
    expect(text).not.toContain("TVQ");
    expect(text).not.toMatch(/GST:\s/);
    expect(text).not.toMatch(/QST:\s/);
  });

  it("renders GST/QST rows and registration numbers when registered", async () => {
    const items = buildInvoiceLineItems({ order, amountCents: 7500 });
    const itemsTotal = items.reduce((sum, item) => sum + item.amountCents, 0);
    const tax = computeInvoiceTax({
      itemsTotalCents: itemsTotal,
      gstNumber: "123456789RT0001",
      qstNumber: "1234567890TQ0001",
      pricesTaxInclusive: true,
    });
    const pdf = await generateInvoicePdf(
      basePdfData({
        items,
        taxRows: tax.taxRows,
        taxRegistrationLines: tax.taxRegistrationLines,
        totalLabel: tax.totalLabel,
        totalCents: tax.totalCents,
      }),
    );

    expect(tax.totalCents).toBe(itemsTotal);
    expect(tax.taxRows).toHaveLength(2);

    const text = pdfText(pdf);
    expect(text).toContain("Total (GST/QST included)");
    expect(text).toContain("GST (5%)");
    expect(text).toContain("QST (9.975%)");
    expect(text).toContain("GST: 123456789RT0001");
    expect(text).toContain("QST: 1234567890TQ0001");
    expect(text).not.toContain("taxes included");
  });

  it("refuses to embed a localhost site URL", async () => {
    await expect(
      generateInvoicePdf(
        basePdfData({
          siteUrl: "http://ericguan.localhost:3000",
          billTo: ["Katia Samson", "katia@katiasamson.com"],
          property: ["2301, rue Saint-Patrick, app. 201"],
          items: [{ description: "2D floor plan, condo - address", amountCents: 7500 }],
          paymentLines: ["Paid by card."],
          closingLine: "Thank you!",
        }),
      ),
    ).rejects.toThrow(/localhost/);
  });
});
