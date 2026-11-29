// CENTRAL-UI-PARITY R1 — die Auskuenfte, mit denen ein Rechner ohne Datenbank DIESELBE
// Oberflaeche fuellt wie der Primary.
//
// Der erste Wurf hatte zwei Fehler, und beide sind hier abgestellt:
//
//   1. Er rief die Ladefunktion des Primary-STORES. Damit schrieb jedes Lesen von aussen in genau
//      den Zustand, den der Mensch am Primary vor sich hat — Liste, Auswahl, Filter.
//   2. Diese Ladefunktion nahm ihre Filiale aus `currentBranchId()`, also aus der Sitzung des
//      Primary. Ein Client aus einer anderen Filiale bekam fremde Daten.
//
// Jetzt gilt: eine Auskunft ruft eine GEMEINSAME, zustandsfreie Ladefunktion — dieselbe, die auch
// der Primary fuer seine eigene Anzeige benutzt — und uebergibt ihr den Ausweis des ANFRAGENDEN.
// Der Ausweis kommt ausschliesslich aus dem bereits geprueften Absender (C4); was der Client im
// Rumpf mitschickt, ist Eingabe, niemals Autoritaet.
//
// Was dieser Weg NICHT ist: kein SQL vom Client, kein beliebiger Store- oder Methodenname, kein
// Spiegel der Datenbank, keine zweite Wahrheit. Zurueck reisen nur einfache, serialisierbare
// Daten — keine Funktionen, keine Ausweise, keine Dateipfade, keine Systemkonfiguration.

import { registerCommand, BusinessError, type CommandResult, type CommandActor } from './command-registry';
import { remoteReadContext, type BusinessReadContext } from '@/core/data/read-context';
import {
  OP_STORE_PRODUCTS_GET, OP_STORE_CUSTOMERS_GET, OP_STORE_INVOICES_GET,
  OP_ORDER_PAYMENTS_GET, OP_SESSION_CONTEXT_GET,
  OP_STORE_SUPPLIERS_GET, OP_STORE_SALES_RETURNS_GET, OP_STORE_CREDIT_NOTES_GET,
  OP_STORE_ORDERS_GET, OP_STORE_CONSIGNMENTS_GET, OP_STORE_PURCHASES_GET,
  OP_STORE_REPAIRS_GET, OP_STORE_AGENTS_GET,
  OP_STORE_EXPENSES_GET, OP_STORE_RECURRING_EXPENSES_GET, OP_STORE_BANKING_GET,
  OP_STORE_PAYABLES_GET, OP_STORE_DEBTS_GET, OP_STORE_GOLD_GET, OP_STORE_METALS_GET,
  OP_STORE_SCRAP_TRADES_GET, OP_STORE_EMPLOYEES_GET, OP_STORE_PARTNERS_GET,
  OP_STORE_TASKS_GET, OP_STORE_DOCUMENTS_GET, OP_STORE_OFFERS_GET, OP_STORE_PRODUCTION_GET,
  OP_STORE_ANALYTICS_GET, OP_ANALYTICS_VAT_EXPORT_GET, OP_DOCUMENTS_CONTENT_GET,
  OP_PAGE_DASHBOARD_GET, OP_PAGE_INVOICE_LIST_GET, OP_PAGE_ORDER_LIST_GET,
  OP_PAGE_CUSTOMER_DETAIL_GET, OP_PAGE_ORDER_DETAIL_GET, OP_PAGE_SUPPLIER_DETAIL_GET,
  OP_PAGE_PRODUCT_DETAIL_GET, OP_PAGE_PURCHASE_CREATE_GET, OP_REFS_NUMBERS_GET,
  OP_METALS_STOCK_BY_KARAT_GET, OP_SEARCH_GLOBAL_GET, OP_PAGE_RECONCILIATION_GET,
  OP_LEDGER_BALANCES_GET, OP_FINANCE_RECEIVABLES_GET, OP_INVENTORY_LOT_AGGREGATES_GET,
  OP_PRODUCT_LOTS_GET, OP_PRODUCT_LOTS_BATCH_GET, OP_EXPENSES_CREDIT_PAID_GET,
  OP_INVENTORY_SESSION_GET, OP_INVENTORY_CHECKS_GET,
} from './store-read-ops';

/** Der Rumpf, den die Route baut: geprüfter Absender plus die Eingabe des Clients. */
interface Envelope {
  readonly actor?: { tenantId?: string; branchId?: string; userId?: string; role?: string };
  readonly input?: Record<string, unknown>;
}

/**
 * Der Ausweis der Anfrage. Er kommt aus dem geprueften Absender — entweder als eigener Parameter
 * (so ruft `executeCommand`) oder aus dem Umschlag, den die Route gebaut hat. Aus dem
 * Client-Rumpf kommt er NIE: `input` wird hier gar nicht erst angesehen.
 */
function contextOf(payload: unknown, actor?: CommandActor): BusinessReadContext {
  const fromEnvelope = (payload as Envelope | null)?.actor;
  return remoteReadContext(actor ?? fromEnvelope);
}

/** Die Eingabe des Clients — ausdruecklich getrennt vom Ausweis. */
function inputOf(payload: unknown): Record<string, unknown> {
  const i = (payload as Envelope | null)?.input;
  return i && typeof i === 'object' ? i : {};
}

/** Eine Kennung, die fehlen DARF. Leer bedeutet: dieser Teil wird nicht gefragt. */
function optionalId(payload: unknown, field: string): string | undefined {
  const v = inputOf(payload)[field];
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/** Eine Liste von Kennungen aus dem Rumpf — begrenzt, und ausschliesslich Zeichenketten. */
function idList(payload: unknown, field: string): string[] {
  const v = inputOf(payload)[field];
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string' && x !== '').slice(0, 500);
}

/** Ein Text aus dem Rumpf — Eingabe des Menschen, nie Autoritaet. */
function optionalText(payload: unknown, field: string): string | undefined {
  const v = inputOf(payload)[field];
  return typeof v === 'string' ? v : undefined;
}

function requiredId(payload: unknown, field: string): string {
  const v = inputOf(payload)[field];
  if (typeof v !== 'string' || v.trim() === '') {
    throw new BusinessError('INPUT_REQUIRED', `${field} is required`);
  }
  return v;
}

// ── Artikel und Kategorien ──────────────────────────────────────────────────
registerCommand(OP_STORE_PRODUCTS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const store = await import('@/stores/productStore');
    // COLLECTIONS-S3 — je Artikel der Verweis auf sein Kartenbild (kein Byte); `cardThumbsVersion`
    // zeigt dem Client, dass der Primary ihn liefert (fehlt er, bleibt der Client beim alten Weg).
    const [{ cardThumbsFor, CARD_THUMBS_VERSION }, { getDatabase }] = await Promise.all([
      import('@/core/media/card-thumbs'), import('@/core/db/database'),
    ]);
    const rows = (sql: string, params: unknown[]) => {
      const res = getDatabase().exec(sql, params as never[]);
      if (res.length === 0) return [];
      const { columns, values } = res[0];
      return values.map((v) => Object.fromEntries(columns.map((c, i) => [c, v[i]])));
    };
    // Die Liste darf an den Verweisen nie scheitern: gelingt ihre Abfrage nicht, reist die Liste ohne
    // sie (ohne `cardThumbsVersion`) — der Client nimmt dann den bisherigen Weg über `products.get`.
    let thumbs: Record<string, unknown> = {};
    try {
      thumbs = { cardThumbs: cardThumbsFor(rows, ctx.tenantId, ctx.branchId), cardThumbsVersion: CARD_THUMBS_VERSION };
    } catch (e) {
      console.warn('[store.products.get] card thumbnails unavailable:', e);
    }
    // AI-OPT 1a — die KI-Vektoren (≈ 29 KB je Artikel) reisen NICHT mit: Der PC2 braucht sie für die Liste nicht,
    // Duplikat- und Fotovergleich laufen am Primary (der Primary prüft Kommissionen vom PC2 selbst). Feld ist optional,
    // ein PC2 v0.8.101 kommt ohne es aus (er verliert nur den lokalen Foto-Hinweis, den ohne Kandidaten-Embedding
    // ohnehin nichts auslöst).
    const liste = store.loadProductsFor(ctx);
    const products = liste.products.map((p) => { const { imageEmbedding: _v, ...rest } = p; void _v; return rest; });
    return { data: { ...liste, products, ...store.loadCategoriesFor(ctx), ...thumbs } };
  },
});

// ── Kunden ──────────────────────────────────────────────────────────────────
registerCommand(OP_STORE_CUSTOMERS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const store = await import('@/stores/customerStore');
    return { data: store.loadCustomersFor(ctx) };
  },
});

// ── Rechnungen ──────────────────────────────────────────────────────────────
registerCommand(OP_STORE_INVOICES_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const store = await import('@/stores/invoiceStore');
    return { data: store.loadInvoicesFor(ctx) };
  },
});

// ── Ein Auftrag, seine Zahlungen: der parametrisierte Weg ───────────────────
registerCommand(OP_ORDER_PAYMENTS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const orderId = requiredId(payload, 'orderId');
    const store = await import('@/stores/orderPaymentStore');
    // Die Filiale steckt im Loader mit in der Abfrage: eine fremde Auftragskennung liefert nichts.
    return { data: store.loadOrderPaymentsFor(ctx, orderId) };
  },
});

// ── Sitzungskontext: Filiale, Name, Waehrung ───────────────────────────────
registerCommand(OP_SESSION_CONTEXT_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const { query } = await import('@/core/db/helpers');
    const rows = query('SELECT id, name, country, currency FROM branches WHERE id = ?', [ctx.branchId]);
    const b = rows[0];
    if (!b) throw new BusinessError('BRANCH_NOT_FOUND', 'the authenticated branch does not exist');
    // ACCOUNTING-OPENING-DATE — der Buchungsstichtag DIESES Primary (seine Datenbank). Am zweiten Rechner nur Anzeige
    // (Mindestdatum, Hinweise); jede Sperre prüft die Hausfunktion hier am Primary mit genau diesem Wert.
    const { accountingOpeningDate } = await import('@/core/accounting/opening-date');
    return {
      data: {
        branch: { id: String(b.id), name: String(b.name ?? ''), country: String(b.country ?? ''), currency: String(b.currency ?? '') },
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        role: ctx.role,
        accountingOpeningDate: accountingOpeningDate(),
      },
    };
  },
});

// ── CENTRAL-UI-PARITY R2A — die uebrigen Kernflaechen ──────────────────────
//
// Alle nach demselben Schnitt: Ausweis aus dem geprueften Absender, gemeinsame Ladefunktion,
// einfache Daten zurueck. Kein Store wird angefasst, keine Abfrage nachgebaut.

registerCommand(OP_STORE_SUPPLIERS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/stores/supplierStore')).loadSuppliersFor(ctx) };
  },
});

registerCommand(OP_STORE_SALES_RETURNS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/stores/salesReturnStore')).loadSalesReturnsFor(ctx) };
  },
});

registerCommand(OP_STORE_CREDIT_NOTES_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/stores/creditNoteStore')).loadCreditNotesFor(ctx) };
  },
});

registerCommand(OP_STORE_ORDERS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/stores/orderStore')).loadOrdersFor(ctx) };
  },
});

registerCommand(OP_STORE_CONSIGNMENTS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/stores/consignmentStore')).loadConsignmentsFor(ctx) };
  },
});

registerCommand(OP_STORE_PURCHASES_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const s = await import('@/stores/purchaseStore');
    // Eine Seite, drei Bestaende: Einkaeufe, offener Wareneingang, Retouren.
    return { data: { ...s.loadPurchasesFor(ctx), ...s.loadPurchaseInboxFor(ctx), ...s.loadPurchaseReturnsFor(ctx) } };
  },
});

registerCommand(OP_STORE_REPAIRS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const s = await import('@/stores/repairStore');
    return { data: { ...s.loadRepairsFor(ctx), ...s.loadRepairLinesFor(ctx) } };
  },
});

registerCommand(OP_STORE_AGENTS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const s = await import('@/stores/agentStore');
    return { data: { ...s.loadAgentsFor(ctx), ...s.loadAgentTransfersFor(ctx) } };
  },
});

// ── CENTRAL-UI-PARITY R2B — Finanzen ───────────────────────────────────────
//
// Derselbe Schnitt wie oben. Was diese Gruppe zusaetzlich zeigt: eine Auswahl ist keine
// Berechtigung. Zeitraum, Kategorie, Status und Gruppierung schraenken eine Liste ein — die
// Filiale und der Mandant kommen ausschliesslich aus dem geprueften Absender und stehen in
// JEDER Abfrage. Zwei Listen hatten diese Grenze bisher gar nicht (Verbindlichkeiten,
// Altgold-Geschaefte); sie haben sie jetzt.

registerCommand(OP_STORE_EXPENSES_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/stores/expenseStore')).loadExpensesFor(ctx) };
  },
});

registerCommand(OP_STORE_RECURRING_EXPENSES_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/stores/recurringExpenseStore')).loadRecurringTemplatesFor(ctx) };
  },
});

registerCommand(OP_STORE_BANKING_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    // Umbuchungen UND die abgeleitete Bewegungsliste: ohne Datenbank laesst sich Letztere
    // drueben nicht nachrechnen.
    return { data: (await import('@/stores/bankingStore')).loadBankingFor(ctx) };
  },
});

registerCommand(OP_STORE_PAYABLES_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/stores/payablesStore')).loadPayablesFor(ctx) };
  },
});

registerCommand(OP_STORE_DEBTS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/stores/debtStore')).loadDebtsFor(ctx) };
  },
});

registerCommand(OP_STORE_GOLD_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const s = await import('@/stores/goldStore');
    // PRE-G5 — der Fachverlauf gehoert in denselben Beutel: PC2 fuellt seinen Bestand aus genau
    // dieser Auskunft, also sieht er die Goldeinsaetze ohne eine zweite Operation.
    return {
      data: {
        ...s.loadGoldPayablesFor(ctx), ...s.loadCustomerGoldCreditsFor(ctx),
        ...s.loadRepairGoldUsageFor(ctx),
        // CUSTOM-ORDER Review — die BHD-Begleichungen der Order-Goldschulden: PC2 listet und nimmt zurück wie der Primary.
        ...s.loadOrderGoldSettlementsFor(ctx),
      },
    };
  },
});

registerCommand(OP_STORE_METALS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/stores/metalStore')).loadMetalsFor(ctx) };
  },
});

registerCommand(OP_STORE_SCRAP_TRADES_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    // Ohne den Nachtrag alter Zeilen: eine Auskunft liest, sie repariert nicht.
    return { data: (await import('@/stores/scrapTradeStore')).loadScrapTradesFor(ctx) };
  },
});

// ── CENTRAL-UI-PARITY R2B — Betriebsfuehrung ───────────────────────────────
//
// Mitarbeiter, Gesellschafter, Aufgaben, Belege, Angebote, Fertigung. Hier wird ausdruecklich
// KEINE Rollenlogik erfunden: was jemand sehen darf, hat die Reautorisierung der Anfrage bereits
// entschieden. Die Ladefunktionen kennen nur die Filiale ihres Ausweises.

registerCommand(OP_STORE_EMPLOYEES_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/stores/employeeStore')).loadEmployeesFor(ctx) };
  },
});

registerCommand(OP_STORE_PARTNERS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const s = await import('@/stores/partnerStore');
    return { data: { ...s.loadPartnersFor(ctx), ...s.loadPartnerTransactionsFor(ctx) } };
  },
});

registerCommand(OP_STORE_TASKS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/stores/taskStore')).loadTasksFor(ctx) };
  },
});

registerCommand(OP_STORE_DOCUMENTS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    // OHNE Dateiinhalt: in dieser Tabelle steht die ganze Datei als Data-URL. Die Liste ist die
    // Auskunft; der Inhalt bleibt dort, wo die Datenbank steht.
    return { data: (await import('@/stores/documentStore')).loadDocumentsFor(ctx, { withContent: false }) };
  },
});

registerCommand(OP_STORE_OFFERS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/stores/offerStore')).loadOffersFor(ctx) };
  },
});

registerCommand(OP_STORE_PRODUCTION_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/stores/productionStore')).loadProductionRecordsFor(ctx) };
  },
});

// ── CENTRAL-UI-PARITY R2C — Auswertung und Belegeinhalt ────────────────────
//
// Die Auswertung ist der Grund, warum es hier EINE Auskunft gibt und nicht fünfzig: die Seite
// rechnete bisher jede Kennzahl selbst in der Datenbank. Über das Netz wären das fünfzig
// Anfragen je Seitenaufbau gewesen — und fünfzig Gelegenheiten, Zahlen aus verschiedenen
// Augenblicken nebeneinander zu zeigen. Jetzt kommt ein begrenztes Ergebnis, in einem Stück.

registerCommand(OP_STORE_ANALYTICS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/core/reports/analytics-snapshot')).loadAnalyticsFor(ctx) };
  },
});

registerCommand(OP_ANALYTICS_VAT_EXPORT_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    // Zeilenweise und damit groß — deshalb steht er nicht in der Auskunft oben, sondern kommt
    // nur, wenn jemand den Knopf drückt.
    return { data: (await import('@/core/reports/analytics-snapshot')).vatExportRowsFor(ctx) };
  },
});

registerCommand(OP_DOCUMENTS_CONTENT_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const documentId = requiredId(payload, 'documentId');
    const doc = (await import('@/stores/documentStore')).documentContentFor(ctx, documentId);
    // Ein Beleg einer fremden Filiale ist nicht „verboten", sondern schlicht nicht da — die
    // Antwort verrät damit nicht einmal, dass es ihn gibt.
    if (!doc) throw new BusinessError('DOCUMENT_NOT_FOUND', 'no such document');
    return { data: doc };
  },
});

// ── CENTRAL-UI-PARITY R2D — die Flaechen, die bisher selbst abfragten ──────
//
// Der Schnitt ist derselbe wie oben, und die Gruppierung ist Absicht: EIN Name je Flaeche statt
// einer je Abfrage. Aus einundvierzig direkten Zugriffen werden elf Auskuenfte — die Seite fragt
// einmal und bekommt, was sie zeigt.
//
// Die Kennung im Rumpf (`customerId`, `productId`, …) ist AUSWAHL. Wer fragen darf, steht im
// geprueften Absender; eine fremde Kennung ist deshalb nicht verboten, sondern leer.

registerCommand(OP_PAGE_DASHBOARD_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/core/data/page-reads')).dashboardExtrasFor(ctx) };
  },
});

registerCommand(OP_PAGE_INVOICE_LIST_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/core/data/page-reads')).invoiceListExtrasFor(ctx) };
  },
});

registerCommand(OP_PAGE_ORDER_LIST_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/core/data/page-reads')).orderPaidTotalsFor(ctx) };
  },
});

registerCommand(OP_PAGE_CUSTOMER_DETAIL_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const customerId = requiredId(payload, 'customerId');
    return { data: (await import('@/core/data/page-reads')).customerDetailReadsFor(ctx, customerId) };
  },
});

registerCommand(OP_PAGE_ORDER_DETAIL_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const orderId = requiredId(payload, 'orderId');
    return { data: (await import('@/core/data/page-reads')).orderDetailReadsFor(ctx, orderId) };
  },
});

registerCommand(OP_PAGE_SUPPLIER_DETAIL_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const supplierId = requiredId(payload, 'supplierId');
    return { data: (await import('@/core/data/page-reads')).supplierDetailReadsFor(ctx, supplierId) };
  },
});

registerCommand(OP_PAGE_PRODUCT_DETAIL_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const productId = requiredId(payload, 'productId');
    return { data: (await import('@/core/data/page-reads')).productDetailReadsFor(ctx, productId) };
  },
});

registerCommand(OP_PAGE_PURCHASE_CREATE_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const s = await import('@/core/data/page-reads');
    return {
      data: s.purchaseCreatePrefillFor(ctx, {
        inboxId: optionalId(payload, 'inboxId'),
        orderId: optionalId(payload, 'orderId'),
        lineIds: idList(payload, 'lineIds'),
      }),
    };
  },
});

registerCommand(OP_REFS_NUMBERS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const s = await import('@/core/data/page-reads');
    return {
      data: s.refNumbersFor(ctx, {
        orders: idList(payload, 'orders'),
        repairs: idList(payload, 'repairs'),
        consignments: idList(payload, 'consignments'),
      }),
    };
  },
});

registerCommand(OP_METALS_STOCK_BY_KARAT_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/core/data/page-reads')).metalStockByKaratFor(ctx) };
  },
});

registerCommand(OP_SEARCH_GLOBAL_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const s = await import('@/core/search/global-search');
    // Nur Eingaben des Menschen reisen mit; welche Tabellen befragt werden, entscheidet das
    // Suchmodul, nicht der Rumpf.
    const filter = optionalText(payload, 'filter');
    return {
      data: s.globalSearchFor(ctx, {
        q: optionalText(payload, 'q') ?? '',
        filter: (['all', 'products', 'customers', 'documents', 'sold'] as const)
          .find((f) => f === filter) ?? 'all',
        dateFrom: optionalText(payload, 'dateFrom'),
        dateTo: optionalText(payload, 'dateTo'),
        amountMin: optionalText(payload, 'amountMin'),
        amountMax: optionalText(payload, 'amountMax'),
        weightMin: optionalText(payload, 'weightMin'),
        weightMax: optionalText(payload, 'weightMax'),
        productStatus: optionalText(payload, 'productStatus'),
      }),
    };
  },
});

registerCommand(OP_PAGE_RECONCILIATION_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    // Nur die AUSKUNFT reist. Repariert wird weiterhin dort, wo die Datenbank steht — jede
    // Storno-Schaltflaeche dieser Seite schreibt, und Schreiben gehoert zu den 40 Buchungen.
    return { data: (await import('@/core/reports/reconciliation-snapshot')).reconciliationSnapshotFor(ctx) };
  },
});

// ── CENTRAL-UI-PARITY R4A — die Kernauskuenfte ─────────────────────────────
//
// Sie sind bewusst nach DOMAENE geschnitten, nicht nach Seite: dieselben Zahlen braucht die
// Uebersicht, die Forderungsseite und der Bericht. Ein Name je Sache, nicht je Bildschirm.

registerCommand(OP_LEDGER_BALANCES_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/core/data/domain-reads')).ledgerBalancesFor(ctx) };
  },
});

registerCommand(OP_FINANCE_RECEIVABLES_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/core/data/domain-reads')).receivableRowsFor(ctx) };
  },
});

registerCommand(OP_INVENTORY_LOT_AGGREGATES_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/core/data/domain-reads')).lotAggregatesFor(ctx) };
  },
});

registerCommand(OP_PRODUCT_LOTS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    // R4A.1 — ohne Artikel ist die ehrliche Antwort „keine Lose", kein Fehler: die Maske fragt
    // schon, bevor der Mensch einen Artikel gewaehlt hat.
    const productId = optionalId(payload, 'productId') ?? '';
    return { data: (await import('@/core/data/domain-reads')).productLotsFor(ctx, productId) };
  },
});

// R4A.1 — dieselbe Auskunft für mehrere Artikel auf einmal: „Rechnung anlegen" braucht die Lose
// jeder Zeile gleichzeitig, und ein Rundgang je Zeile wäre weder schnell noch ehrlich.
registerCommand(OP_PRODUCT_LOTS_BATCH_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const productIds = idList(payload, 'productIds');
    return { data: (await import('@/core/data/domain-reads')).productLotsBatchFor(ctx, productIds) };
  },
});

registerCommand(OP_EXPENSES_CREDIT_PAID_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: (await import('@/core/data/domain-reads')).creditPaidFor(ctx) };
  },
});

// ── Inventur (R6C) ──────────────────────────────────────────────────────────
// Das Arbeitsblatt des offenen Laufs DIESER Filiale und die letzte Beobachtung je Artikel. Gefragt
// werden nur Artikel der Filiale des Anfragenden — eine fremde Kennung bleibt einfach unbeantwortet.
registerCommand(OP_INVENTORY_SESSION_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const house = await import('@/core/stock/inventory-house');
    const { tauriInventoryCore } = await import('@/core/stock/inventory-core');
    const { getDatabase } = await import('@/core/db/database');
    const raw = inputOf(payload).productIds;
    const asked = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x !== '') : [];
    const db = getDatabase() as never;
    const mine = [...house.productsOfBranch(db, ctx.branchId, asked)];
    return { data: { sheet: house.readSheet(db, ctx.branchId), latest: mine.length ? await tauriInventoryCore().latest(mine) : {} } };
  },
});

// Der Verlauf eines Artikels (Artikelseite). Nur für einen Artikel dieser Filiale.
registerCommand(OP_INVENTORY_CHECKS_GET, {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const productId = requiredId(payload, 'productId');
    const rawLimit = inputOf(payload).limit;
    const limit = typeof rawLimit === 'number' && Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 20;
    const house = await import('@/core/stock/inventory-house');
    const { getDatabase } = await import('@/core/db/database');
    if (!house.productsOfBranch(getDatabase() as never, ctx.branchId, [productId]).has(productId)) return { data: { checks: [] } };
    const { listStockChecks } = await import('@/core/stock/stock-check');
    return { data: { checks: await listStockChecks(productId, limit) } };
  },
});

// ── Rückzahlungen eines Darlehens (R6D) ─────────────────────────────────────
// Die Darlehensmaske zeigt sie im Detail. `debt_payments` kennt keine Filiale — sie steckt im
// Darlehen: eine Kennung aus einer fremden Filiale liefert deshalb schlicht keine Zeilen.
registerCommand('debts.payments.get', {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const debtId = requiredId(payload, 'debtId');
    return { data: (await import('@/stores/debtStore')).loadDebtPaymentsFor(ctx, debtId) };
  },
});

// ── Edelmetall-Spotpreise (R6D) ─────────────────────────────────────────────
// Die drei Tagespreise je Gramm der Filiale des ANFRAGENDEN — dieselbe Einstellung, aus der der
// Primary Spot und Schmelzwert eines Metalls ableitet. PC2 zeigt sie; ändern geht nur über
// `metals.set_spot_price`. Der Rumpf trägt nichts: die Filiale steht im geprüften Absender.
registerCommand('metals.spot_prices.get', {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    return { data: { ...(await import('@/core/metals/metal-house')).spotPricesFor(ctx) } };
  },
});

// ── Lieferanten-Guthaben (R6D) ──────────────────────────────────────────────
// Die offenen Guthaben EINES Lieferanten in der Filiale des ANFRAGENDEN — fuer den Credit-Modus am
// Einkauf, den Guthaben-Modus von „Pay Supplier" und die Guthaben-Karte (samt Refund-Eignung). Die
// Lieferantenkennung ist Auswahl: eine fremde liefert schlicht keine Zeilen.
registerCommand('suppliers.credits.get', {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const supplierId = requiredId(payload, 'supplierId');
    return { data: (await import('@/stores/supplierStore')).supplierCreditsFor(ctx, supplierId) };
  },
});

// ── Rechnungsdruck (INVOICE-A5) ─────────────────────────────────────────────
// Die aktuellen Firmendaten der Filiale des ANFRAGENDEN und die Zahlungswege EINER Rechnung — PC2
// fragt bei jedem Druck, statt eine eigene Firmen-Konfiguration zu halten. Die Rechnungskennung ist
// Auswahl: eine fremde liefert keine Zahlungswege (die Firmendaten sind die der eigenen Filiale).
registerCommand('page.invoice_print.get', {
  kind: 'read',
  handler: async (payload, actor): Promise<CommandResult> => {
    const ctx = contextOf(payload, actor);
    const invoiceId = requiredId(payload, 'invoiceId');
    return { data: { ...(await import('@/core/data/page-reads')).invoicePrintFor(ctx, invoiceId) } };
  },
});
