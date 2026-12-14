// CENTRAL-C1 — die Brücke an ihren vier Lebenszyklusfällen geprüft, nicht nur am guten Tag.
//
// Der gute Tag ist der einfache Teil. Interessant sind die Fälle, in denen niemand mehr antworten
// KANN: der Renderer ist noch nicht bereit, er wurde neu geladen, das Programm wird beendet, oder
// er schweigt. Jeder davon muss eine eigene, sofortige Begründung liefern — eine Zeitgrenze für
// alles wäre dieselbe Auskunft dreißig Sekunden später und ohne Hinweis, was zu tun ist.
//
// Gefahren wird das ECHTE Register (`Bridge`); nur die Zustellung ans Fenster ist gestellt, weil es
// im Test kein Fenster gibt. Der Ersatz zählt mit und kann bewusst schweigen oder scheitern.

use super::bridge::*;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Ein Fenster, das es nicht gibt: merkt sich die Aufträge und antwortet nur, wenn man es sagt.
struct TestSink {
    seen: Mutex<Vec<Envelope>>,
    delivered: AtomicUsize,
    fail_delivery: AtomicBool,
}

impl TestSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            seen: Mutex::new(Vec::new()),
            delivered: AtomicUsize::new(0),
            fail_delivery: AtomicBool::new(false),
        })
    }
    fn last(&self) -> Option<Envelope> {
        self.seen.lock().unwrap().last().cloned()
    }
    fn count(&self) -> usize {
        self.delivered.load(Ordering::SeqCst)
    }
}

/// `Bridge` nimmt eine Box; der Test will danach noch mitlesen, also teilen sich beide ein `Arc`.
struct SharedSink(Arc<TestSink>);

impl CommandSink for SharedSink {
    fn deliver(&self, envelope: &Envelope) -> Result<(), String> {
        if self.0.fail_delivery.load(Ordering::SeqCst) {
            return Err("no window".into());
        }
        self.0.seen.lock().unwrap().push(envelope.clone());
        self.0.delivered.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

fn bridge_with_sink() -> (Bridge, Arc<TestSink>) {
    let sink = TestSink::new();
    (Bridge::new(Box::new(SharedSink(sink.clone()))), sink)
}

const SHORT: Duration = Duration::from_millis(250);
/// Fuer Fuellauftraege, die nur einen Eintrag erzeugen sollen: so kurz wie moeglich.
const TINY: Duration = Duration::from_millis(1);

// ── 1) Der gute Tag ────────────────────────────────────────────────────────
#[tokio::test]
async fn a_reply_from_the_renderer_becomes_the_answer() {
    let (bridge, sink) = bridge_with_sink();
    let bridge = Arc::new(bridge);
    let gen = bridge.announce_generation();
    assert_eq!(gen, 1, "die erste Anmeldung ist Generation 1");

    let b = bridge.clone();
    let s = sink.clone();
    let responder = tokio::spawn(async move {
        // Warten, bis der Auftrag wirklich zugestellt ist — kein Schlafen als Ersatz für eine
        // Bedingung: es wird auf den Eintrag geprüft.
        for _ in 0..200 {
            if let Some(env) = s.last() {
                return b.reply(
                    &env.op_id,
                    env.generation,
                    Reply::Ok { value: serde_json::json!({ "echo": 42 }) },
                );
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        panic!("der Auftrag wurde nie zugestellt");
    });

    let got = bridge
        .submit_with_timeout(OP_PROBE, serde_json::json!({ "echo": 42 }), Duration::from_secs(5))
        .await
        .expect("die Brücke muss antworten");
    responder.await.unwrap().unwrap();

    match got {
        Reply::Ok { value } => assert_eq!(value["echo"], 42, "das Ergebnis kommt unverändert an"),
        other => panic!("unerwartete Antwort: {other:?}"),
    }
    assert_eq!(sink.count(), 1, "genau einmal zugestellt");
    assert_eq!(bridge.pending_count(), 0, "und nichts bleibt im Register liegen");
}

// ── 2) Der Renderer schweigt ───────────────────────────────────────────────
#[tokio::test]
async fn silence_ends_in_a_bounded_failure_and_leaves_nothing_behind() {
    let (bridge, sink) = bridge_with_sink();
    bridge.announce_generation();

    let err = bridge
        .submit_with_timeout(OP_PROBE, serde_json::Value::Null, SHORT)
        .await
        .expect_err("Schweigen darf nicht als Erfolg gelten");
    assert_eq!(err, BridgeError::Timeout);
    assert_eq!(err.code(), "BRIDGE_TIMEOUT");
    assert_eq!(err.http_status(), 504, "der Client soll wissen, dass es zu lange dauerte");
    assert_eq!(sink.count(), 1, "gesendet wurde er trotzdem");
    assert_eq!(
        bridge.pending_count(),
        0,
        "der Eintrag ist weg — ein Register, das nur wächst, wäre ein Leck"
    );
}

// ── 3) Der Renderer ist noch nicht bereit ──────────────────────────────────
#[tokio::test]
async fn before_the_renderer_announces_itself_nothing_is_even_sent() {
    let (bridge, sink) = bridge_with_sink();
    // KEINE Anmeldung.
    let err = bridge
        .submit_with_timeout(OP_PROBE, serde_json::Value::Null, SHORT)
        .await
        .expect_err("ohne Geschäftsmaschine gibt es keine Ausführung");
    assert_eq!(err, BridgeError::NotReady);
    assert_eq!(err.code(), "BRIDGE_RENDERER_NOT_READY");
    assert_eq!(err.http_status(), 503, "später nochmal, nicht 'zu lange gedauert'");
    assert_eq!(
        sink.count(),
        0,
        "und es wurde GAR NICHT gesendet — kein Ereignis ins Leere"
    );
}

// ── 4) F5: der Renderer wird neu geladen ───────────────────────────────────
#[tokio::test]
async fn a_reload_ends_the_open_requests_of_the_old_renderer() {
    let (bridge, sink) = bridge_with_sink();
    let bridge = Arc::new(bridge);
    let first = bridge.announce_generation();

    let b = bridge.clone();
    let pending = tokio::spawn(async move {
        b.submit_with_timeout(OP_PROBE, serde_json::Value::Null, Duration::from_secs(30))
            .await
    });
    for _ in 0..200 {
        if bridge.pending_count() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    assert_eq!(bridge.pending_count(), 1, "der Auftrag wartet");

    // Neuladen: neue Generation.
    let second = bridge.announce_generation();
    assert_eq!(second, first + 1, "jedes Renderer-Leben hat seine eigene Nummer");

    let err = pending.await.unwrap().expect_err("er darf nicht weiterleben");
    assert_eq!(err, BridgeError::Reloaded, "und zwar SOFORT, nicht erst in der Zeitgrenze");
    assert_eq!(err.code(), "BRIDGE_RENDERER_RELOADED");

    // Und eine Antwort aus dem alten Leben wird nicht mehr angenommen.
    let old = sink.last().expect("zugestellt war er");
    let late = bridge.reply(&old.op_id, first, Reply::Ok { value: serde_json::json!({}) });
    assert_eq!(
        late.unwrap_err(),
        BridgeError::Reloaded,
        "eine Antwort des alten Fensters gehört zu einem Auftrag, den es nicht mehr gibt"
    );
}

#[tokio::test]
async fn after_a_reload_the_new_renderer_works_normally() {
    let (bridge, sink) = bridge_with_sink();
    let bridge = Arc::new(bridge);
    bridge.announce_generation();
    let gen2 = bridge.announce_generation();

    let b = bridge.clone();
    let s = sink.clone();
    tokio::spawn(async move {
        for _ in 0..200 {
            if let Some(env) = s.last() {
                let _ = b.reply(&env.op_id, env.generation, Reply::Ok { value: serde_json::json!({ "n": 1 }) });
                return;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    });
    let got = bridge
        .submit_with_timeout(OP_PROBE, serde_json::Value::Null, Duration::from_secs(5))
        .await
        .expect("das neue Fenster antwortet");
    assert!(matches!(got, Reply::Ok { .. }));
    assert_eq!(sink.last().unwrap().generation, gen2, "unter der neuen Nummer");
}

// ── 5) Das Programm wird beendet ───────────────────────────────────────────
#[tokio::test]
async fn shutting_down_resolves_the_waiting_and_refuses_the_new() {
    let (bridge, sink) = bridge_with_sink();
    let bridge = Arc::new(bridge);
    bridge.announce_generation();

    let b = bridge.clone();
    let pending = tokio::spawn(async move {
        b.submit_with_timeout(OP_PROBE, serde_json::Value::Null, Duration::from_secs(30))
            .await
    });
    for _ in 0..200 {
        if bridge.pending_count() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }

    bridge.stop_accepting();

    let err = pending.await.unwrap().expect_err("wer wartet, bekommt eine Begründung");
    assert_eq!(err, BridgeError::Reloaded, "das Fenster, das ihn ausführen sollte, geht");
    assert_eq!(bridge.pending_count(), 0);

    let after = bridge
        .submit_with_timeout(OP_PROBE, serde_json::Value::Null, SHORT)
        .await
        .expect_err("danach wird nichts mehr angenommen");
    assert_eq!(after, BridgeError::ShuttingDown);
    assert_eq!(after.code(), "BRIDGE_SHUTTING_DOWN");
    assert_eq!(sink.count(), 1, "der zweite wurde nicht mehr gesendet");
}

// ── 6) Was nicht auf der Liste steht, erreicht den Renderer nie ────────────
#[tokio::test]
async fn a_name_that_is_not_allow_listed_never_reaches_the_renderer() {
    let (bridge, sink) = bridge_with_sink();
    bridge.announce_generation();

    for name in ["invoiceStore.createInvoice", "SELECT * FROM products", "", "bridge.Probe"] {
        let err = bridge
            .submit_with_timeout(name, serde_json::Value::Null, SHORT)
            .await
            .expect_err("nur die Liste zählt");
        assert_eq!(err, BridgeError::OpNotAllowed, "abgelehnt: {name}");
        assert_eq!(err.http_status(), 400, "das ist ein Fehler des Aufrufers");
    }
    assert_eq!(sink.count(), 0, "und nichts davon wurde zugestellt");
    // C2 hat sechs LESEVORGAENGE dazugelegt, C3B eine veraendernde Operation, C3C zwei weitere,
    // C3D zwei, C3E sieben Lesevorgaenge und fuenf Buchungen. Was zaehlt, ist nicht die Anzahl,
    // sondern dass jeder Name darauf einzeln durchdacht ist — und dass die Probe weiter dabei ist.
    assert!(REMOTE_OPS.contains(&OP_PROBE), "die Probe steht auf der Liste");
    assert_eq!(
        REMOTE_OPS.len(),
        230,
        "Probe, achtundachtzig Lesevorgaenge und hundertneununddreissig Buchungen (UX-0136: Bestandskorrekturen im Zeitraum fuer den Inventory-Report; Owner 11.12.2026: Costs & History am Artikel; v0.8.123: Change payment method; v0.8.121: I collected from customer — Abzuege und Agentenanteil; Owner 23.11.2026: Artikelvarianten — Modell verbinden, aus dem Modell nehmen, gemeinsame Bilder; Owner 19.11.2026: Endrechnungsdatum berichtigen; Owner 14.11.2026: Remove eines Approval-Transfers; v0.8.101: Cancel return an einer Lieferantenrueckgabe; CUSTOMER ACCOUNT C: Settle Balance und Undo settlement im Kundenkonto; v0.8.94: Zahlungsdatum eines Einkaufs berichtigen; v0.8.91: die SKU-Vorschau; PURCHASE-EDIT: Bearbeiten, Finanzkorrektur, Zahlung stornieren, Pruefauskunft, Ueberleitung der Einstandskorrekturen; B1 OPENING ACCOUNTING: Eroeffnungsbelege erfassen und stornieren, die Uebersicht; INITIAL QTY: Berichtigung der ersten Mengeneingabe; OPENING BALANCES: Eroeffnungsposten erfassen und stornieren, Kundenzahlung, drei Auskuenfte; OLD STOCK: Altbestand dazu, Eroeffnungsvorschau; STOCK CORRECTION: Abgang, Storno, Karte am Artikel; BULK METAL V1: vier Lot-Aktionen, vier Auskuenfte;R6C: sieben Stammdaten, vier Inventur, zwei Inventur-Auskuenfte; R6D: achtundzwanzig Geld/Steuer/Gold/Metall, drei Auskuenfte; R6E: acht Angebot/Rechnung/Retoure/Transfer/Nachricht; R6F: vierzehn Einkauf/Auftrag/Kommission/Produktion/Buero; R7A: der Fertigungsabschluss; PRE-G5: die Duplikatsauskunft; MEDIA-INBOX: der Posteingang des Telefons; PARTNER-ITEMS: sechs Handlungen gemeinsam gekaufter Artikel; INVOICE-A5: die Druckauskunft)"
    );
    for op in [
        OP_INVOICES_CREATE,
        OP_CUSTOMERS_CREATE,
        OP_CUSTOMERS_UPDATE,
        OP_PRODUCTS_CREATE,
        OP_PRODUCTS_UPDATE,
        OP_INVOICES_UPDATE,
        OP_INVOICES_RECORD_PAYMENT,
        OP_PURCHASES_CREATE,
        OP_CONSIGNMENTS_CREATE,
        OP_CONSIGNMENTS_UPDATE,
        OP_ORDERS_CREATE,
        OP_ORDERS_UPDATE,
        OP_REPAIRS_CREATE,
        OP_REPAIRS_UPDATE,
        OP_TRANSFERS_CREATE,
        OP_TRANSFERS_UPDATE,
        OP_TRANSFERS_MARK_RETURNED,
        OP_INVOICES_APPLY_CREDIT,
        OP_INVOICES_UPDATE_PAYMENT,
        OP_INVOICES_DELETE_PAYMENT,
        OP_ORDERS_CONVERT_TO_INVOICE,
        OP_CONSIGNMENTS_RECORD_PAYOUT,
        OP_TRANSFERS_MARK_SOLD,
        OP_TRANSFERS_MARK_SETTLED,
        OP_RETURNS_CREATE,
        OP_RETURNS_APPROVE,
        OP_RETURNS_REFUND,
        OP_RETURNS_RECORD_REFUND_PAYMENT,
        OP_ORDERS_UPDATE_STATUS,
        OP_ORDERS_ADD_PAYMENT,
        OP_ORDERS_DELETE_PAYMENT,
        OP_CONSIGNMENTS_RECORD_SALE,
        OP_CONSIGNMENTS_MARK_RETURNED,
        OP_REPAIRS_UPDATE_STATUS,
        OP_REPAIRS_CREATE_INVOICE,
        OP_REPAIRS_ADD_LINE,
        OP_REPAIRS_UPDATE_LINE,
        OP_REPAIRS_CANCEL_LINE,
        OP_TRANSFERS_CONVERT_TO_INVOICE,
        OP_TRANSFERS_CONVERT_MANY_TO_INVOICE,
        OP_INVOICES_CANCEL,
        OP_SUPPLIERS_CREATE,
        OP_SUPPLIERS_UPDATE,
        OP_AGENTS_UPDATE,
        OP_PARTNERS_CREATE,
        OP_PARTNERS_UPDATE,
        OP_EMPLOYEES_CREATE,
        OP_EMPLOYEES_UPDATE,
        OP_INVENTORY_START,
        OP_INVENTORY_SAVE,
        OP_INVENTORY_FINISH,
        OP_INVENTORY_RECORD_CHECK,
        OP_TAX_RECORD_PAYMENT,
        OP_BANKING_TRANSFER,
        OP_PARTNERS_RECORD_TX,
        OP_DEBTS_CREATE,
        OP_DEBTS_UPDATE,
        OP_DEBTS_RECORD_PAYMENT,
        OP_EXPENSES_CREATE,
        OP_EXPENSES_UPDATE,
        OP_EXPENSES_RECORD_PAYMENT,
        OP_EXPENSES_TEMPLATE_CREATE,
        OP_EXPENSES_TEMPLATE_UPDATE,
        OP_PURCHASES_RECORD_PAYMENT,
        OP_PURCHASES_APPLY_CREDIT,
        OP_SUPPLIERS_PAY,
        OP_SUPPLIERS_APPLY_CREDIT,
        OP_SUPPLIERS_REFUND_CREDIT,
        OP_GOLD_PAYABLES_SETTLE,
        OP_GOLD_CUSTOMER_CREDITS_SETTLE,
        OP_REPAIRS_RECORD_GOLD_USAGE,
        OP_REPAIRS_ADD_MATERIAL,
        OP_ORDERS_ADD_COST,
        OP_ORDERS_REMOVE_COST,
        OP_METALS_CREATE,
        OP_METALS_UPDATE_STATUS,
        OP_METALS_SET_SPOT_PRICE,
        OP_SCRAP_TRADES_CREATE,
        OP_SCRAP_TRADES_UPDATE,
        OP_SCRAP_TRADES_CANCEL,
        OP_OFFERS_CREATE,
        OP_OFFERS_UPDATE,
        OP_OFFERS_SET_STATUS,
        OP_OFFERS_CONVERT_TO_INVOICE,
        OP_INVOICES_SET_BUTTERFLY,
        OP_RETURNS_CANCEL,
        OP_TRANSFERS_UNDO_CONVERT,
        OP_CUSTOMERS_LOG_MESSAGE,
        OP_PURCHASES_RETURN_TO_SUPPLIER,
        OP_PURCHASES_CANCEL,
        OP_PURCHASES_DISMISS_INBOX,
        OP_ORDERS_CANCEL,
        OP_ORDERS_UPDATE_LINE_STATUS,
        OP_ORDERS_MARK_LINE_ORDERED,
        OP_ORDERS_UPDATE_LINE,
        OP_CONSIGNMENTS_RETURN_AFTER_SALE,
        OP_CONSIGNMENTS_CANCEL_SALE,
        OP_PRODUCTION_CREATE,
        OP_TASKS_CREATE,
        OP_TASKS_UPDATE,
        OP_DOCUMENTS_UPLOAD,
        OP_DOCUMENTS_SET_OCR,
        OP_PRODUCTION_COMPLETE,
        OP_PARTNER_ITEMS_RECORD_MOVEMENT,
        OP_PARTNER_ITEMS_SETTLE_SALE,
        OP_PARTNER_ITEMS_OFFSET,
        OP_PARTNER_ITEMS_CANCEL_MOVEMENT,
        OP_PARTNER_ITEMS_TAKE_OVER,
        OP_PARTNER_ITEMS_CHANGE_PARTNERS,
    ] {
        assert!(REMOTE_OPS.contains(&op), "die freigegebene Buchung {op} fehlt");
    }
    for op in [
        OP_INVENTORY_SESSION_GET,
        OP_INVENTORY_CHECKS_GET,
        OP_METALS_SPOT_PRICES_GET,
        OP_DEBTS_PAYMENTS_GET,
        OP_SUPPLIERS_CREDITS_GET,
        OP_PAGE_INVOICE_PRINT_GET,
    ] {
        assert!(REMOTE_OPS.contains(&op), "die Auskunft {op} fehlt");
    }
    let mutations: Vec<&&str> = REMOTE_OPS
        .iter()
        .filter(|op| !op.ends_with(".list") && !op.ends_with(".get") && ***op != *OP_PROBE)
        .collect();
    assert_eq!(
        mutations,
        vec![
            &OP_INVOICES_CREATE,
            &OP_CUSTOMERS_CREATE,
            &OP_CUSTOMERS_UPDATE,
            &OP_PRODUCTS_CREATE,
            &OP_PRODUCTS_UPDATE,
            &OP_INVOICES_UPDATE,
            &OP_INVOICES_RECORD_PAYMENT,
            &OP_PURCHASES_CREATE,
            &OP_CONSIGNMENTS_CREATE,
            &OP_CONSIGNMENTS_UPDATE,
            &OP_ORDERS_CREATE,
            &OP_ORDERS_UPDATE,
            &OP_REPAIRS_CREATE,
            &OP_REPAIRS_UPDATE,
            &OP_TRANSFERS_CREATE,
            &OP_TRANSFERS_UPDATE,
            &OP_TRANSFERS_MARK_RETURNED,
            &OP_INVOICES_APPLY_CREDIT,
            &OP_INVOICES_UPDATE_PAYMENT,
            &OP_INVOICES_DELETE_PAYMENT,
            &OP_ORDERS_CONVERT_TO_INVOICE,
            &OP_CONSIGNMENTS_RECORD_PAYOUT,
            &OP_TRANSFERS_MARK_SOLD,
            &OP_TRANSFERS_MARK_SETTLED,
            &OP_RETURNS_CREATE,
            &OP_RETURNS_APPROVE,
            &OP_RETURNS_REFUND,
            &OP_RETURNS_RECORD_REFUND_PAYMENT,
            &OP_ORDERS_UPDATE_STATUS,
            &OP_ORDERS_ADD_PAYMENT,
            &OP_ORDERS_DELETE_PAYMENT,
            &OP_CONSIGNMENTS_RECORD_SALE,
            &OP_CONSIGNMENTS_MARK_RETURNED,
            &OP_REPAIRS_UPDATE_STATUS,
            &OP_REPAIRS_CREATE_INVOICE,
            &OP_REPAIRS_ADD_LINE,
            &OP_REPAIRS_UPDATE_LINE,
            &OP_REPAIRS_CANCEL_LINE,
            &OP_TRANSFERS_CONVERT_TO_INVOICE,
            &OP_TRANSFERS_CONVERT_MANY_TO_INVOICE,
            &OP_INVOICES_CANCEL,
            &OP_SUPPLIERS_CREATE,
            &OP_SUPPLIERS_UPDATE,
            &OP_AGENTS_UPDATE,
            &OP_PARTNERS_CREATE,
            &OP_PARTNERS_UPDATE,
            &OP_EMPLOYEES_CREATE,
            &OP_EMPLOYEES_UPDATE,
            &OP_INVENTORY_START,
            &OP_INVENTORY_SAVE,
            &OP_INVENTORY_FINISH,
            &OP_INVENTORY_RECORD_CHECK,
            &OP_TAX_RECORD_PAYMENT,
            &OP_BANKING_TRANSFER,
            &OP_PARTNERS_RECORD_TX,
            &OP_DEBTS_CREATE,
            &OP_DEBTS_UPDATE,
            &OP_DEBTS_RECORD_PAYMENT,
            &OP_EXPENSES_CREATE,
            &OP_EXPENSES_UPDATE,
            &OP_EXPENSES_RECORD_PAYMENT,
            &OP_EXPENSES_TEMPLATE_CREATE,
            &OP_EXPENSES_TEMPLATE_UPDATE,
            &OP_PURCHASES_RECORD_PAYMENT,
            &OP_PURCHASES_APPLY_CREDIT,
            &OP_SUPPLIERS_PAY,
            &OP_SUPPLIERS_APPLY_CREDIT,
            &OP_SUPPLIERS_REFUND_CREDIT,
            &OP_GOLD_PAYABLES_SETTLE,
            &OP_GOLD_CUSTOMER_CREDITS_SETTLE,
            &OP_REPAIRS_RECORD_GOLD_USAGE,
            &OP_REPAIRS_ADD_MATERIAL,
            &OP_ORDERS_ADD_COST,
            &OP_ORDERS_REMOVE_COST,
            &OP_METALS_CREATE,
            &OP_METALS_UPDATE_STATUS,
            &OP_METALS_SET_SPOT_PRICE,
            &OP_SCRAP_TRADES_CREATE,
            &OP_SCRAP_TRADES_UPDATE,
            &OP_SCRAP_TRADES_CANCEL,
            &OP_OFFERS_CREATE,
            &OP_OFFERS_UPDATE,
            &OP_OFFERS_SET_STATUS,
            &OP_OFFERS_CONVERT_TO_INVOICE,
            &OP_INVOICES_SET_BUTTERFLY,
            &OP_RETURNS_CANCEL,
            &OP_TRANSFERS_UNDO_CONVERT,
            &OP_CUSTOMERS_LOG_MESSAGE,
            &OP_PURCHASES_RETURN_TO_SUPPLIER,
            &OP_PURCHASES_CANCEL,
            &OP_PURCHASES_DISMISS_INBOX,
            &OP_ORDERS_CANCEL,
            &OP_ORDERS_UPDATE_LINE_STATUS,
            &OP_ORDERS_MARK_LINE_ORDERED,
            &OP_ORDERS_UPDATE_LINE,
            &OP_CONSIGNMENTS_RETURN_AFTER_SALE,
            &OP_CONSIGNMENTS_CANCEL_SALE,
            &OP_PRODUCTION_CREATE,
            &OP_TASKS_CREATE,
            &OP_TASKS_UPDATE,
            &OP_DOCUMENTS_UPLOAD,
            &OP_DOCUMENTS_SET_OCR,
            &OP_PRODUCTION_COMPLETE,
            // MEDIA-INBOX — der Posteingang des Telefons: eine benannte Buchung statt eines
            // allgemeinen Abgleich-Pushes mit Bildbytes in der Zeile.
            &OP_PURCHASE_INBOX_CREATE,
            // PARTNER-ITEMS — Geld gemeinsam gekaufter Artikel, gebucht am Primary.
            &OP_PARTNER_ITEMS_RECORD_MOVEMENT,
            &OP_PARTNER_ITEMS_SETTLE_SALE,
            &OP_PARTNER_ITEMS_OFFSET,
            &OP_PARTNER_ITEMS_CANCEL_MOVEMENT,
            &OP_PARTNER_ITEMS_TAKE_OVER,
            &OP_PARTNER_ITEMS_CHANGE_PARTNERS,
            // BULK METAL V1 — vier manuelle Lot-Aktionen mit action_id-Replay (Rechte am Primary).
            &OP_BULK_WRITE_OFF,
            &OP_BULK_CLOSE_LOT,
            &OP_BULK_CORRECT_WEIGHT,
            &OP_BULK_REVERSE_ADJUSTMENT,
            // STOCK CORRECTION — Abgang und Storno, nur Owner (Rechte am Primary, Hausfolge mit action_id-Replay).
            &OP_STOCK_ISSUE,
            &OP_STOCK_CANCEL,
            // OLD STOCK — weitere Stuecke Altbestand, nur Owner, keine Buchung.
            &OP_OLD_STOCK_ADD,
            // OPENING BALANCES — Eroeffnungsposten (nur Owner, Beleg ohne Buchung) und die Kundenzahlung ueber offene Rechnungen.
            &OP_OPENING_CREATE,
            &OP_OPENING_CANCEL,
            &OP_CUSTOMERS_SETTLE,
            // INITIAL QTY — die erste Mengeneingabe eines unberuehrten Artikels berichtigen (nur Owner, keine Buchung).
            &OP_STOCK_CORRECT_INITIAL,
            // B1 OPENING ACCOUNTING — Eroeffnungsbelege erfassen/ersetzen und stornieren (nur Owner, keine Buchung).
            &OP_OPENING_ACCOUNTS_CREATE,
            &OP_OPENING_ACCOUNTS_CANCEL,
            // PURCHASE-EDIT — einen Einkauf bearbeiten, korrigieren (nur Owner), eine Zahlung stornieren (nur Owner).
            &OP_PURCHASES_UPDATE,
            &OP_PURCHASES_CORRECT,
            &OP_PURCHASES_VOID_PAYMENT,
            // v0.8.94 — das Datum einer erfassten Einkaufszahlung berichtigen (nur Owner).
            &OP_PURCHASES_CORRECT_PAYMENT_DATE,
            // CUSTOMER ACCOUNT C — Settle Balance und die Aufhebung einer ganzen STL (Recht wie Record Payment, ohne Geld).
            &OP_CUSTOMERS_SETTLE_BALANCE,
            &OP_CUSTOMERS_SETTLEMENT_REVERSE,
            // v0.8.101 — eine gebuchte Lieferantenrueckgabe zuruecknehmen (nur Owner; Geld nur bestaetigt).
            &OP_PURCHASES_CANCEL_RETURN,
            // Owner 14.11.2026 — „Remove" eines Approval-Transfers (die eine freigegebene Loeschung, gefuehrt vom Haus).
            &OP_TRANSFERS_REMOVE,
            // Owner 19.11.2026 — das Endrechnungsdatum berichtigen (nur ADMIN; Pruefung und Speicherung am Primary).
            &OP_INVOICES_CORRECT_FINAL_DATE,
            // Owner 10.12.2026 — die Steuerart je Rechnungszeile berichtigen (nur ADMIN; Storno + Neubuchung am Primary).
            &OP_INVOICES_CORRECT_VAT,
            // Owner 23.11.2026 — Artikelvarianten: Modell verbinden, aus dem Modell nehmen, gemeinsame Bilder (nur Zuordnung/Verweise).
            &OP_PRODUCT_MODELS_GROUP,
            &OP_PRODUCT_MODELS_UNGROUP,
            &OP_PRODUCT_MODELS_MERGE_PHOTOS,
            // v0.8.121 — „I collected from customer": Abzuege am Transfer und der Agentenanteil.
            &OP_TRANSFERS_SET_COLLECTION,
            &OP_AGENTS_SHARE_MOVEMENT,
            // v0.8.123 — „Change payment method" (nur ADMIN; Rueck- und Neubuchung am Originaltag am Primary).
            &OP_PAYMENTS_CHANGE_METHOD,
            // Owner 11.12.2026 — „Costs & History" am Artikel (ADMIN/MANAGER; Hausfolge am Primary).
            &OP_ITEM_COSTS_CHANGE,
        ],
        "und NUR diese hundertneununddreissig veraendern etwas — kein Loeschen von aussen ausser dem gefuehrten
         Transfer-Remove, kein Storno mit Geld ausser den ausdruecklich freigegebenen (R6E: Retourenstorno nur fuer den
         Eigentuemer, Umwandlung zuruecknehmen als Rechnungsstorno statt Loeschen)"
    );
    // CENTRAL-C3H — und die Gegenprobe zur Freischaltung: was C3G ausdruecklich als Klasse C am
    // Primary gelassen hat, steht auch nach sechzehn neuen Namen NICHT auf der Liste.
    for forbidden in [
        "invoices.set_special_mark",
        "invoices.delete",
        "orders.cancel_with_money",
        "orders.delete",
        // R6F — `consignments.cancel_sale` ist seither ausdruecklich freigegeben (Rechnungsstorno ueber die
        // R6E-Grundlage statt Loeschen, eine Transaktion). `mark_returned_after_sale` war nie der Name.
        "consignments.mark_returned_after_sale",
        "consignments.delete",
        "repairs.delete",
        // R6E — `transfers.undo_convert` und `returns.cancel` sind seither ausdruecklich freigegeben:
        // die Umwandlung wird als Rechnungsstorno zurueckgenommen (die Rechnung bleibt als Beleg), der
        // Retourenstorno bleibt dem Eigentuemer vorbehalten. Loeschen bleibt Primary-only.
        "transfers.delete",
    ] {
        assert!(
            !REMOTE_OPS.contains(&forbidden),
            "{forbidden} ist zerstoerend/administrativ und bleibt am Primary"
        );
    }
    // PURCHASE-EDIT (Owner-Entscheide D1–D14) — der Einkauf HAT jetzt ein Aendern, und zwar genau EINE
    // Hausfolge am Primary (`editPurchaseInHouse`): der Fernweg schreibt die Bewertung der Ware nicht ein
    // zweites Mal, er nennt nur Fassung, Grund und neue Werte. Ein Loeschen des Einkaufs gibt es weiter nicht.
    assert!(REMOTE_OPS.contains(&"purchases.update"), "die Bearbeitung eines Einkaufs ist freigegeben");
    assert!(!REMOTE_OPS.contains(&"purchases.delete"), "ein Einkauf wird nicht aus der Ferne geloescht");
}

// ── 7) Zustellung scheitert ────────────────────────────────────────────────
#[tokio::test]
async fn a_failed_delivery_is_reported_at_once_not_waited_out() {
    let (bridge, sink) = bridge_with_sink();
    bridge.announce_generation();
    sink.fail_delivery.store(true, Ordering::SeqCst);

    let started = std::time::Instant::now();
    let err = bridge
        .submit_with_timeout(OP_PROBE, serde_json::Value::Null, Duration::from_secs(30))
        .await
        .expect_err("ohne Zustellung gibt es keine Antwort");
    assert_eq!(err, BridgeError::DeliveryFailed);
    assert!(started.elapsed() < Duration::from_secs(5), "und zwar sofort, nicht nach 30 Sekunden");
    assert_eq!(bridge.pending_count(), 0, "der Eintrag wurde wieder entfernt");
}

// ── 8) Antworten auf Aufträge, die niemand erwartet ────────────────────────
#[tokio::test]
async fn a_reply_nobody_waits_for_changes_nothing() {
    let (bridge, _sink) = bridge_with_sink();
    let gen = bridge.announce_generation();
    // Eine erfundene Kennung: der Renderer kann keine Kennung vergeben, nur Rust.
    let r = bridge.reply("made-up-op-id", gen, Reply::Ok { value: serde_json::json!({}) });
    assert!(r.is_ok(), "still verworfen, nicht als Fehler des Systems");
    assert_eq!(bridge.pending_count(), 0);
}

// ── 9) Die drei Ausgänge bleiben unterscheidbar ────────────────────────────
#[tokio::test]
async fn business_and_infrastructure_answers_stay_apart() {
    let (bridge, sink) = bridge_with_sink();
    let bridge = Arc::new(bridge);
    bridge.announce_generation();

    for expected in [
        Reply::BusinessError { code: "STOCK_UNAVAILABLE".into(), message: "nichts mehr da".into() },
        Reply::InfrastructureError { code: "BRIDGE_COMMAND_FAILED".into() },
    ] {
        let b = bridge.clone();
        let s = sink.clone();
        let want = expected.clone();
        tokio::spawn(async move {
            for _ in 0..200 {
                if let Some(env) = s.last() {
                    let _ = b.reply(&env.op_id, env.generation, want.clone());
                    return;
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        });
        let got = bridge
            .submit_with_timeout(OP_PROBE, serde_json::Value::Null, Duration::from_secs(5))
            .await
            .expect("beide sind Antworten, keine Störungen der Brücke");
        assert_eq!(got, expected, "der Ausgang bleibt, wie der Renderer ihn nannte");
        // Für die nächste Runde: der Ersatz hält nur den letzten Auftrag, also leeren.
        sink.seen.lock().unwrap().clear();
    }
}

// ── 9b) POST-PARITY R7C R3 — vom durablen Nachweis abgewiesen: nicht als Besitzer merken ─────
#[tokio::test]
async fn a_request_the_durable_ledger_refused_does_not_block_the_original_afterwards() {
    let (bridge, sink) = bridge_with_sink();
    let bridge = Arc::new(bridge);
    bridge.announce_generation();
    // Nach einem Neustart kennt der Speicher die Kennung nicht; sie steht nur im durablen Nachweis
    // des Renderers — dort gehört sie dem ursprünglichen Rumpf.
    const ID: &str = "7c7c7c7c-1a2b-4c3d-8e4f-5a6b7c8d9e0f";
    let original = serde_json::json!({ "firstName": "R7C", "lastName": "Offen" });
    let other = serde_json::json!({ "firstName": "R7C", "lastName": "Geaendert" });

    // (1) Ein anderer Rumpf unter der Kennung: der Renderer weist ihn ab (Nachweis-Konflikt).
    let b = bridge.clone();
    let s = sink.clone();
    tokio::spawn(async move {
        for _ in 0..500 {
            if let Some(env) = s.last() {
                let _ = b.reply(&env.op_id, env.generation, Reply::NotExecuted {
                    code: "BRIDGE_COMMAND_ID_CONFLICT".into(),
                    message: "this command id is already used for a different request".into(),
                });
                return;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    });
    let refused = bridge
        .submit_as(&identity_with(ID, OP_PROBE, "user-a", &other), "ADMIN", other.clone(), Duration::from_secs(5))
        .await
        .expect("eine Antwort des Renderers");
    assert!(matches!(refused, Reply::NotExecuted { .. }), "der Nachweis hat abgewiesen");
    assert_eq!(bridge.remembered_identities(), 0, "die abgewiesene Identität bleibt nicht als Besitzer stehen");
    sink.seen.lock().unwrap().clear();

    // (2) Der ursprüngliche Auftrag unter derselben Kennung wird zugestellt (nicht 409 aus dem Speicher)
    //     — der Renderer entscheidet aus dem Nachweis (Replay).
    let b = bridge.clone();
    let s = sink.clone();
    tokio::spawn(async move {
        for _ in 0..500 {
            if let Some(env) = s.last() {
                let _ = b.reply(&env.op_id, env.generation, Reply::Ok { value: serde_json::json!({ "replayed": true }) });
                return;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    });
    let replay = bridge
        .submit_as(&identity_with(ID, OP_PROBE, "user-a", &original), "ADMIN", original.clone(), Duration::from_secs(5))
        .await
        .expect("zugestellt, nicht vom Speicher abgewiesen");
    assert_eq!(replay, Reply::Ok { value: serde_json::json!({ "replayed": true }) });
    // Der Zähler des Ersatzes läuft über den ganzen Test: je Anfrage genau eine Zustellung.
    assert_eq!(sink.count(), 2, "die abgewiesene und der ursprüngliche — je genau eine Zustellung");

    // (3) Danach ist der Speicherschutz wieder da: ein anderer Rumpf wird VOR der Zustellung abgewiesen.
    let again = bridge
        .submit_as(&identity_with(ID, OP_PROBE, "user-a", &other), "ADMIN", other, SHORT)
        .await
        .expect_err("die Kennung gehört wieder dem ursprünglichen Rumpf");
    assert_eq!(again, BridgeError::CommandIdConflict);
}

// ── 10) Jeder Fehler hat seinen eigenen Code und Status ────────────────────
#[test]
fn every_state_says_something_different() {
    let all = [
        BridgeError::NotReady,
        BridgeError::ShuttingDown,
        BridgeError::OpNotAllowed,
        BridgeError::Reloaded,
        BridgeError::Timeout,
        BridgeError::DeliveryFailed,
    ];
    let codes: std::collections::HashSet<&str> = all.iter().map(|e| e.code()).collect();
    assert_eq!(codes.len(), all.len(), "kein Zustand teilt seinen Namen mit einem anderen");
    assert!(all.iter().all(|e| e.code().starts_with("BRIDGE_")), "und alle sind erkennbar");
    // 400 / 503 / 504 sind drei verschiedene Handlungsanweisungen — nicht alles ist 500.
    assert_eq!(BridgeError::OpNotAllowed.http_status(), 400);
    assert_eq!(BridgeError::Timeout.http_status(), 504);
    assert_eq!(BridgeError::NotReady.http_status(), 503);
}

// ── 11) Die Verdrahtung, die man nicht laufen sehen kann ───────────────────
#[test]
fn the_wiring_is_what_it_claims_to_be() {
    let routes = include_str!("sync/routes.rs");
    assert!(
        routes.contains(".route(\"/command\", post(command_execute))"),
        "der Auftragsweg ist registriert"
    );
    // Er MUSS hinter der Anmeldung liegen: im `protected`-Block, vor dem `route_layer`.
    let cmd = routes.find(".route(\"/command\"").expect("route");
    let layer = routes.find("auth::auth_middleware").expect("auth layer");
    assert!(cmd < layer, "der Auftragsweg liegt im geschuetzten Block");
    // Kein allgemeines Ausfuehren, kein SQL-Feld.
    assert!(!routes.contains("fn sql_execute"), "es gibt keinen SQL-Endpunkt");
    assert!(
        routes.contains("crate::bridge::REMOTE_OPS.contains"),
        "die Route prueft die Zulassungsliste selbst"
    );
    assert!(
        routes.contains("\"userId\": claims.sub"),
        "wer fragt, kommt aus dem geprueften Token, nicht aus dem Rumpf"
    );

    let lib = include_str!("lib.rs");
    assert!(lib.contains("bridge_announce_ready,") && lib.contains("bridge_reply,"), "beide Kommandos registriert");
    // Die Bruecke darf NICHT in einem Start ohne Datenwurzel stehen: sie wird nach dem
    // Erstlauf-Zweig installiert, der vorher zurueckkehrt.
    let first_run = lib.find("Ok(data_root::Resolution::FirstRunUndecided)").expect("first run branch");
    let install = lib.find("bridge::install(").expect("install");
    assert!(first_run < install, "ein Start ohne Datenwurzel bekommt keine Kommandobruecke");
    // Beim Herunterfahren zuerst die Bruecke schliessen, dann den Server stoppen.
    let stop_bridge = lib.find("b.stop_accepting()").expect("stop_accepting");
    let stop_server = lib.find("let _ = server.stop().await;").expect("server stop");
    assert!(stop_bridge < stop_server, "erst keine neuen Auftraege, dann den Server");

    // Der Ereignisname muss auf beiden Seiten derselbe sein.
    let listener = include_str!("../../src/core/bridge/bridge-listener.ts");
    assert!(
        listener.contains(&format!("'{}'", EVENT_COMMAND)),
        "Renderer und Rust nennen dasselbe Ereignis"
    );
    // Verglichen wird der VERTRAG, nicht seine Zeilenenden: eine Datei, die jemand mit einem
    // anderen Editor gespeichert hat, aendert die Zulassungsliste nicht — und ein Test, der daran
    // scheitert, sagt etwas Falsches aus.
    let registry = include_str!("../../src/core/bridge/command-registry.ts").replace("\r\n", "\n");
    let registry = registry.as_str();
    assert!(
        registry.contains(&format!("export const OP_PROBE = '{}'", OP_PROBE)),
        "und dieselbe Operation"
    );
}

// ── 12) Ein verlorener Antwortweg ist kein „nicht passiert" ───────────────
//
// Die gefährlichste Fehlannahme dieser Schicht. Der Auftrag WAR beim Renderer; der kann ihn
// vollständig ausgeführt und gespeichert haben, und nur die Antwort ging verloren. Wer daraufhin
// wiederholt, bucht zweimal. Deshalb sagt jeder Fehler jetzt zusätzlich, was er über die
// AUSFÜHRUNG weiß — und die Grenze liegt exakt bei der Zustellung.
#[tokio::test]
async fn a_lost_reply_is_unknown_not_failed() {
    let (bridge, sink) = bridge_with_sink();
    bridge.announce_generation();

    let err = bridge
        .submit_with_timeout(OP_PROBE, serde_json::Value::Null, SHORT)
        .await
        .expect_err("keine Antwort");
    assert_eq!(err, BridgeError::Timeout);
    assert_eq!(sink.count(), 1, "er war unterwegs");
    assert_eq!(
        err.outcome(),
        Outcome::Unknown,
        "also ist offen, ob er lief — NICHT 'ist nicht passiert'"
    );
    assert_eq!(err.outcome().as_str(), "unknown");
}

#[tokio::test]
async fn everything_that_never_left_is_safe_to_retry() {
    // Diese vier scheitern VOR dem Senden. Nur bei ihnen darf ein Client bedenkenlos wiederholen.
    for e in [
        BridgeError::NotReady,
        BridgeError::ShuttingDown,
        BridgeError::OpNotAllowed,
        BridgeError::DeliveryFailed,
    ] {
        assert_eq!(e.outcome(), Outcome::NotExecuted, "{} ist sicher", e.code());
    }
    // Diese beiden waren unterwegs.
    for e in [BridgeError::Timeout, BridgeError::Reloaded] {
        assert_eq!(e.outcome(), Outcome::Unknown, "{} ist offen", e.code());
    }
    // Und die Prüfung ist wirklich am Zustand festgemacht, nicht am Statuscode: 503 gibt es in
    // beiden Klassen.
    assert_eq!(BridgeError::ShuttingDown.http_status(), 503);
    assert_eq!(BridgeError::Reloaded.http_status(), 503);
    assert_ne!(
        BridgeError::ShuttingDown.outcome(),
        BridgeError::Reloaded.outcome(),
        "derselbe Statuscode, verschiedene Gewissheit"
    );
}

#[tokio::test]
async fn a_reload_after_dispatch_is_also_unknown() {
    let (bridge, _sink) = bridge_with_sink();
    let bridge = Arc::new(bridge);
    bridge.announce_generation();
    let b = bridge.clone();
    let pending = tokio::spawn(async move {
        b.submit_with_timeout(OP_PROBE, serde_json::Value::Null, Duration::from_secs(30))
            .await
    });
    for _ in 0..200 {
        if bridge.pending_count() == 1 { break; }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    bridge.announce_generation();
    let err = pending.await.unwrap().expect_err("aufgeloest");
    assert_eq!(err.outcome(), Outcome::Unknown, "auch ein Neuladen sagt nichts ueber die Ausfuehrung");
}

// ── 13) Die logische Kennung gehört dem Client — geprüft und gebunden ─────
#[tokio::test]
async fn a_command_id_must_be_a_uuid() {
    assert!(is_valid_command_id("4f8b1a2c-9d3e-4a5b-8c7d-0e1f2a3b4c5d"));
    for bad in [
        "",
        "nope",
        "4F8B1A2C-9D3E-4A5B-8C7D-0E1F2A3B4C5D", // Grossschreibung: eine zweite Schreibweise waere eine zweite Kennung
        "4f8b1a2c9d3e4a5b8c7d0e1f2a3b4c5d",
        "../../etc/passwd",
        "'; DROP TABLE products; --",
    ] {
        assert!(!is_valid_command_id(bad), "abgelehnt: {bad}");
    }
}

fn identity(id: &str, op: &str, user: &str) -> CommandIdentity {
    CommandIdentity {
        command_id: id.to_string(),
        tenant_id: "tenant-1".into(),
        branch_id: "branch-main".into(),
        user_id: user.into(),
        op: op.to_string(),
        payload_hash: payload_fingerprint(&serde_json::Value::Null),
    }
}

#[tokio::test]
async fn the_same_id_for_something_else_is_refused() {
    let (bridge, sink) = bridge_with_sink();
    bridge.announce_generation();
    const ID: &str = "4f8b1a2c-9d3e-4a5b-8c7d-0e1f2a3b4c5d";

    // Erster Versuch: laeuft (und laeuft in die Zeitgrenze, das reicht — er wurde gesendet).
    let first = bridge
        .submit_as(&identity(ID, OP_PROBE, "user-a"), "ADMIN", serde_json::Value::Null, SHORT)
        .await;
    assert_eq!(first.unwrap_err(), BridgeError::Timeout);
    assert_eq!(sink.count(), 1);

    // Dieselbe Kennung, derselbe Absender, dieselbe Operation: das ist eine Wiederholung.
    let retry = bridge
        .submit_as(&identity(ID, OP_PROBE, "user-a"), "ADMIN", serde_json::Value::Null, SHORT)
        .await;
    assert_eq!(retry.unwrap_err(), BridgeError::Timeout, "eine Wiederholung ist erlaubt");
    assert_eq!(sink.count(), 2);

    // Dieselbe Kennung, ANDERER Benutzer: ein Widerspruch.
    let stolen = bridge
        .submit_as(&identity(ID, OP_PROBE, "user-b"), "ADMIN", serde_json::Value::Null, SHORT)
        .await;
    assert_eq!(stolen.unwrap_err(), BridgeError::CommandIdConflict);
    assert_eq!(sink.count(), 2, "und er wurde GAR NICHT gesendet");
    assert_eq!(
        BridgeError::CommandIdConflict.outcome(),
        Outcome::NotExecuted,
        "ein abgewiesener Widerspruch ist sicher nicht passiert"
    );
    assert_eq!(BridgeError::CommandIdConflict.http_status(), 409);

    // Und eine kaputte Kennung erreicht ebenfalls nichts.
    let bad = bridge
        .submit_as(&identity("nope", OP_PROBE, "user-a"), "ADMIN", serde_json::Value::Null, SHORT)
        .await;
    assert_eq!(bad.unwrap_err(), BridgeError::BadCommandId);
    assert_eq!(sink.count(), 2);
}

// ── 14) Wo der durable Nachweis fehlt, wird nichts Veraenderndes registriert ─
#[test]
fn the_route_takes_a_client_command_id_and_reports_the_outcome_class() {
    let routes = include_str!("sync/routes.rs");
    assert!(routes.contains("rename = \"commandId\""), "die logische Kennung kommt vom Client");
    assert!(routes.contains("submit_as(&identity"), "und wird gebunden, nicht bloss weitergereicht");
    assert!(
        routes.contains("command_id: req.command_id.clone()")
            && routes.contains("tenant_id: claims.tenant_id.clone()")
            && routes.contains("user_id: claims.sub.clone()"),
        "gebunden an den GEPRUEFTEN Absender, nicht an den Rumpf"
    );
    assert!(
        routes.contains("\"outcome\": e.outcome().as_str()"),
        "jede Fehlerantwort sagt, ob wiederholt werden darf"
    );

    // Und der Riegel gegen veraendernde Fernoperationen steht im Renderer-Code. Seit C3B ist er
    // eine namentliche Zulassung statt eines Schalters: ein Schalter haette in einem Zug JEDE
    // kuenftige Mutation registrierbar gemacht.
    let registry = include_str!("../../src/core/bridge/command-registry.ts").replace("\r\n", "\n");
    let registry = registry.as_str();
    assert!(
        allow_listed_names(registry).contains(
            "export const ALLOWED_MUTATIONS: readonly string[] = [\n  'invoices.create',\n  'customers.create', 'customers.update',\n  'products.create', 'products.update',\n  'invoices.update', 'invoices.record_payment',\n  'purchases.create',\n  'consignments.create', 'consignments.update',\n  'orders.create', 'orders.update',\n  'repairs.create', 'repairs.update',\n  'transfers.create', 'transfers.update', 'transfers.mark_returned',\n  'invoices.apply_credit', 'invoices.update_payment', 'invoices.delete_payment',\n  'orders.convert_to_invoice',\n  'consignments.record_payout',\n  'transfers.mark_sold', 'transfers.mark_settled',\n  'returns.create', 'returns.approve', 'returns.refund', 'returns.record_refund_payment',\n  'orders.update_status', 'orders.add_payment', 'orders.delete_payment',\n  'consignments.record_sale', 'consignments.mark_returned',\n  'repairs.update_status', 'repairs.create_invoice',\n  'repairs.add_line', 'repairs.update_line', 'repairs.cancel_line',\n  'transfers.convert_to_invoice', 'transfers.convert_many_to_invoice',\n  'invoices.cancel',\n  'suppliers.create', 'suppliers.update', 'agents.update',\n  'partners.create', 'partners.update', 'employees.create', 'employees.update',\n  'inventory.start', 'inventory.save', 'inventory.finish', 'inventory.record_check',\n  'tax.record_payment', 'banking.transfer', 'partners.record_tx',\n  'debts.create', 'debts.update', 'debts.record_payment',\n  'expenses.create', 'expenses.update', 'expenses.record_payment',\n  'expenses.template_create', 'expenses.template_update',\n  'purchases.record_payment', 'purchases.apply_credit',\n  'suppliers.pay', 'suppliers.apply_credit', 'suppliers.refund_credit',\n  'gold.payables.settle', 'gold.customer_credits.settle',\n  'repairs.record_gold_usage', 'repairs.add_material',\n  'orders.add_cost', 'orders.remove_cost',\n  'metals.create', 'metals.update_status', 'metals.set_spot_price',\n  'scrap_trades.create', 'scrap_trades.update', 'scrap_trades.cancel',\n  'offers.create', 'offers.update', 'offers.set_status', 'offers.convert_to_invoice',\n  'invoices.set_butterfly', 'returns.cancel', 'transfers.undo_convert', 'customers.log_message',\n  'purchases.return_to_supplier', 'purchases.cancel', 'purchases.dismiss_inbox',\n  'orders.cancel', 'orders.update_line_status', 'orders.mark_line_ordered', 'orders.update_line',\n  'consignments.return_after_sale', 'consignments.cancel_sale',\n  'production.create', 'tasks.create', 'tasks.update', 'documents.upload', 'documents.set_ocr',\n  'production.complete',\n  'purchase_inbox.create',\n  'partner_items.record_movement', 'partner_items.settle_sale', 'partner_items.offset', 'partner_items.cancel_movement',\n  'partner_items.take_over', 'partner_items.change_partners',\n  'bulk_metals.write_off', 'bulk_metals.close_lot', 'bulk_metals.correct_weight', 'bulk_metals.reverse_adjustment',\n  'stock_adjustments.issue', 'stock_adjustments.cancel',\n  'stock_adjustments.add_old_stock',\n  'opening_balances.create', 'opening_balances.cancel',\n  'customers.settle',\n  'stock_adjustments.correct_initial',\n  'opening_accounts.create', 'opening_accounts.cancel',\n  'purchases.update', 'purchases.correct', 'purchases.void_payment',\n  'purchases.correct_payment_date',\n  'customers.settle_balance', 'customers.settlement_reverse',\n  'purchases.cancel_return',\n  'transfers.remove',\n  'invoices.correct_final_date',\n  'invoices.correct_vat',\n  'product_models.group', 'product_models.ungroup', 'product_models.merge_photos',\n  'transfers.set_collection', 'agents.share_movement',\n  'payments.change_method',\n  'item_costs.change',\n];"
        ),
        "genau diese hundertneununddreissig veraendernden Namen sind freigegeben — und keiner mehr (Owner 11.12.2026: Costs & History; v0.8.123: Change payment method; v0.8.121: I collected; Owner 23.11.2026: Artikelvarianten; Owner 19.11.2026: Endrechnungsdatum berichtigen; Owner 14.11.2026: Transfer-Remove; v0.8.101: Cancel return; CUSTOMER ACCOUNT C: Settle Balance, Undo settlement; PURCHASE-EDIT: Bearbeiten, Finanzkorrektur, Zahlung stornieren, Zahlungsdatum berichtigen; INITIAL QTY: Berichtigung der ersten Mengeneingabe; OPENING BALANCES: Eroeffnungsposten erfassen/stornieren, Kundenzahlung; OLD STOCK: Altbestand dazu; STOCK CORRECTION: Abgang und Storno; R6C: sieben Stammdaten, vier Inventur; R6D: achtundzwanzig Geld/Steuer/Gold/Metall; R6E: acht; R6F: vierzehn; R7A: eins; BULK METAL V1: vier)"
    );
    assert!(
        registry.contains("if (spec.kind === 'mutation' && !ALLOWED_MUTATIONS.includes(op))"),
        "erst die KLASSE, dann der NAME — ein neu benanntes invoice.save faellt an beidem"
    );
}

/// Der Block `ALLOWED_MUTATIONS` OHNE seine Kommentarzeilen. Verglichen wird der Vertrag —
/// die Namen und ihre Reihenfolge —, nicht die Begruendung, die daneben steht.
fn allow_listed_names(registry: &str) -> String {
    registry
        .lines()
        .filter(|l| !l.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n")
}

// ── 15) Die Kennung benennt eine Absicht, nicht nur einen Absender ────────
//
// Ohne den Rumpf wäre die Kennung ein bloßes Etikett: derselbe Name könnte zweimal etwas ANDERES
// bedeuten. Wenn später ein durabler Nachweis fragt „ist das hier schon gelaufen?", muss die
// Antwort sich auf DIESELBE Buchung beziehen — sonst gilt eine fremde Buchung als erledigt und die
// echte fällt aus. Deshalb gehört der semantische Rumpf zur Identität.
fn identity_with(id: &str, op: &str, user: &str, payload: &serde_json::Value) -> CommandIdentity {
    CommandIdentity {
        command_id: id.to_string(),
        tenant_id: "tenant-1".into(),
        branch_id: "branch-main".into(),
        user_id: user.into(),
        op: op.to_string(),
        payload_hash: payload_fingerprint(payload),
    }
}

#[tokio::test]
async fn the_same_id_with_the_same_payload_is_a_retry() {
    let (bridge, sink) = bridge_with_sink();
    bridge.announce_generation();
    const ID: &str = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
    let body = serde_json::json!({ "amount": 100, "customer": "c-1" });

    let first = bridge
        .submit_as(&identity_with(ID, OP_PROBE, "user-a", &body), "ADMIN", body.clone(), SHORT)
        .await;
    assert_eq!(first.unwrap_err(), BridgeError::Timeout, "gesendet");
    // Dieselbe Absicht, noch einmal — und bewusst mit ANDERER Feldreihenfolge geschrieben.
    let same_meaning = serde_json::json!({ "customer": "c-1", "amount": 100 });
    assert_eq!(
        payload_fingerprint(&body),
        payload_fingerprint(&same_meaning),
        "die Reihenfolge der Felder aendert die Bedeutung nicht"
    );
    let retry = bridge
        .submit_as(&identity_with(ID, OP_PROBE, "user-a", &same_meaning), "ADMIN", same_meaning, SHORT)
        .await;
    assert_eq!(retry.unwrap_err(), BridgeError::Timeout, "eine Wiederholung ist erlaubt");
    assert_eq!(sink.count(), 2, "und wurde auch wirklich gesendet");
}

#[tokio::test]
async fn the_same_id_with_a_different_payload_is_refused_before_dispatch() {
    let (bridge, sink) = bridge_with_sink();
    bridge.announce_generation();
    const ID: &str = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
    let body = serde_json::json!({ "amount": 100, "customer": "c-1" });

    let first = bridge
        .submit_as(&identity_with(ID, OP_PROBE, "user-a", &body), "ADMIN", body.clone(), SHORT)
        .await;
    assert_eq!(first.unwrap_err(), BridgeError::Timeout);
    assert_eq!(sink.count(), 1);

    // Ein einziger geänderter Betrag ist eine ANDERE Buchung.
    let changed = serde_json::json!({ "amount": 100_000, "customer": "c-1" });
    let err = bridge
        .submit_as(&identity_with(ID, OP_PROBE, "user-a", &changed), "ADMIN", changed, SHORT)
        .await
        .expect_err("derselbe Name fuer etwas anderes");
    assert_eq!(err, BridgeError::CommandIdConflict);
    assert_eq!(err.http_status(), 409);
    assert_eq!(err.outcome(), Outcome::NotExecuted, "sicher nicht passiert");
    assert_eq!(sink.count(), 1, "und er wurde GAR NICHT zugestellt");
}

#[tokio::test]
async fn a_changed_identity_still_conflicts_even_with_the_same_payload() {
    let (bridge, sink) = bridge_with_sink();
    bridge.announce_generation();
    const ID: &str = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";
    let body = serde_json::json!({ "amount": 7 });

    assert_eq!(
        bridge
            .submit_as(&identity_with(ID, OP_PROBE, "user-a", &body), "ADMIN", body.clone(), SHORT)
            .await
            .unwrap_err(),
        BridgeError::Timeout
    );
    // Gleicher Rumpf, anderer Benutzer — die bisherige Bindung gilt weiter.
    let err = bridge
        .submit_as(&identity_with(ID, OP_PROBE, "user-b", &body), "ADMIN", body.clone(), SHORT)
        .await
        .expect_err("fremder Absender");
    assert_eq!(err, BridgeError::CommandIdConflict);
    assert_eq!(sink.count(), 1, "nicht zugestellt");

    // Und der Fingerabdruck unterscheidet wirklich: zwei verschiedene Ruempfe, zwei Werte.
    assert_ne!(
        payload_fingerprint(&serde_json::json!({ "amount": 7 })),
        payload_fingerprint(&serde_json::json!({ "amount": 8 })),
        "ein anderer Inhalt ergibt einen anderen Fingerabdruck"
    );

    // Die Route bindet den Rumpf des CLIENTS, nicht die Huelle mit dem Absender darin.
    let routes = include_str!("sync/routes.rs");
    assert!(
        routes.contains("payload_hash: crate::bridge::payload_fingerprint(&req.payload)"),
        "gebunden wird der semantische Rumpf"
    );
}

// ── 16) Der Schutz merkt sich nur, was kürzlich war ───────────────────────
//
// Die Bindung von Kennung zu Absicht war eine Landkarte, die nur wuchs: jede neue Kennung blieb bis
// zum Prozessende liegen. In einem Programm, das monatelang läuft, ist das ein Leck. Der Zweck ist
// aber eng — eine versehentliche SOFORTIGE Wiederverwendung mit anderem Inhalt soll auffallen —
// also reicht ein begrenzter Vorrat der letzten Kennungen.
//
// Was dabei nicht passieren darf: einen Eintrag verdrängen, auf dem gerade ein Auftrag läuft.
// Seine eigene Wiederholung würde dann mitten im Lauf plötzlich als etwas Neues gelten.
#[tokio::test]
async fn the_identity_store_stays_bounded() {
    let (bridge, _sink) = bridge_with_sink();
    bridge.announce_generation();
    let body = serde_json::json!({ "n": 1 });

    // Deutlich mehr Kennungen als der Vorrat fasst — jede genau einmal.
    for i in 0..(IDENTITY_RETENTION + 200) {
        let id = format!("{:08x}-0000-4000-8000-000000000000", i);
        let _ = bridge
            .submit_as(&identity_with(&id, OP_PROBE, "user-a", &body), "ADMIN", body.clone(), TINY)
            .await;
    }
    let kept = bridge.remembered_identities();
    assert!(
        kept <= IDENTITY_RETENTION,
        "der Vorrat bleibt begrenzt ({kept} <= {IDENTITY_RETENTION})"
    );
    assert!(kept > 0, "…und er ist nicht einfach leer");
}

#[tokio::test]
async fn a_running_command_is_never_evicted() {
    let (bridge, _sink) = bridge_with_sink();
    let bridge = Arc::new(bridge);
    bridge.announce_generation();
    const ID: &str = "aaaaaaaa-0000-4000-8000-00000000ffff";
    let body = serde_json::json!({ "amount": 1 });

    // Ein Auftrag, der lange offen bleibt.
    let b = bridge.clone();
    let held = tokio::spawn({
        let body = body.clone();
        async move {
            b.submit_as(
                &identity_with(ID, OP_PROBE, "user-a", &body),
                "ADMIN",
                body,
                Duration::from_secs(30),
            )
            .await
        }
    });
    for _ in 0..200 {
        if bridge.pending_count() == 1 { break; }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }

    // Genug andere Kennungen, um den Vorrat mehrfach zu fuellen.
    let other = serde_json::json!({ "n": 2 });
    for i in 0..(IDENTITY_RETENTION + 50) {
        let id = format!("{:08x}-1111-4000-8000-000000000000", i);
        let _ = bridge
            .submit_as(&identity_with(&id, OP_PROBE, "user-a", &other), "ADMIN", other.clone(), TINY)
            .await;
    }

    // Der laufende Auftrag ist noch geschuetzt: dieselbe Kennung mit ANDEREM Inhalt faellt auf.
    let changed = serde_json::json!({ "amount": 999 });
    let err = bridge
        .submit_as(&identity_with(ID, OP_PROBE, "user-a", &changed), "ADMIN", changed, SHORT)
        .await
        .expect_err("die laufende Kennung darf nicht verdraengt worden sein");
    assert_eq!(err, BridgeError::CommandIdConflict);

    bridge.stop_accepting();
    let _ = held.await.unwrap();
}

#[tokio::test]
async fn within_the_retention_a_changed_payload_still_conflicts() {
    let (bridge, _sink) = bridge_with_sink();
    bridge.announce_generation();
    const ID: &str = "bbbbbbbb-0000-4000-8000-000000000001";
    let first = serde_json::json!({ "amount": 100 });
    let _ = bridge
        .submit_as(&identity_with(ID, OP_PROBE, "user-a", &first), "ADMIN", first, SHORT)
        .await;

    // Ein paar andere dazwischen — weit unterhalb der Grenze, also bleibt die Bindung erhalten.
    let filler = serde_json::json!({ "n": 3 });
    for i in 0..10 {
        let id = format!("{:08x}-2222-4000-8000-000000000000", i);
        let _ = bridge
            .submit_as(&identity_with(&id, OP_PROBE, "user-a", &filler), "ADMIN", filler.clone(), TINY)
            .await;
    }

    let changed = serde_json::json!({ "amount": 101 });
    let err = bridge
        .submit_as(&identity_with(ID, OP_PROBE, "user-a", &changed), "ADMIN", changed, SHORT)
        .await
        .expect_err("innerhalb des Vorrats faellt das auf");
    assert_eq!(err, BridgeError::CommandIdConflict);
}

#[test]
fn the_retention_is_not_an_exactly_once_claim() {
    // Was hier steht, ist ein Schutz gegen ein Versehen — kein Geschaeftsversprechen. Faellt eine
    // alte Kennung aus dem Vorrat, wuerde Rust dieselbe Kennung mit neuem Inhalt wieder
    // durchlassen. In C1 war das folgenlos, weil nichts Veraenderndes lief. Seit C3B laeuft etwas,
    // und die Zusage haengt nicht mehr an diesem Vorrat, sondern am DURABLEN Nachweis im Renderer:
    // er ist auf die Kennung geschluesselt, traegt den Rumpf-Fingerabdruck und ueberlebt jeden
    // Neustart — eine verdraengte Kennung mit neuem Inhalt laeuft dort in einen Konflikt.
    let ledger = include_str!("../../src/core/bridge/command-ledger.ts");
    assert!(
        ledger.contains("remote_command_ledger") && ledger.contains("command_id"),
        "der durable Nachweis liegt in der Geschaeftsdatenbank und ist auf die Kennung geschluesselt"
    );
    assert!(
        ledger.contains("payload_hash"),
        "und er haelt den Fingerabdruck des Rumpfs — sonst waere die Kennung nur ein Etikett"
    );
    let bridge_src = include_str!("bridge.rs");
    assert!(
        bridge_src.contains("nur prozessweit") || bridge_src.contains("nicht-durable")
            || bridge_src.contains("prozessweite"),
        "und die Datei sagt selbst, dass dieser Schutz nicht durable ist"
    );
}

// -- POST-PARITY R7B PP-12 -- the deadline of the document paths ------------------------------------
//
// Normal commands keep the short deadline; only the three paths that carry a whole file through the
// Primary get an allowance derived from their LARGEST admissible case. The constants must agree with
// the renderer contract (row limit, OCR pixel cap), or the derivation is about a different system.

fn upload_with(len: usize) -> serde_json::Value {
    serde_json::json!({ "fileName": "x.png", "docClass": "other", "content": "a".repeat(len) })
}

#[test]
fn normal_commands_keep_the_short_deadline() {
    for op in [OP_PROBE, "invoices.create", "customers.update", "products.create", "store.documents.get", "expenses.create"] {
        assert_eq!(timeout_for(op, &serde_json::json!({ "content": "a".repeat(1_000_000) }), 0), DEFAULT_TIMEOUT, "{op}");
        // The database term is only for the two WRITING document paths — a big database leaves
        // every other command at 20 s (scope: normal commands keep the short deadline).
        assert_eq!(timeout_for(op, &serde_json::json!({}), 900_000_000), DEFAULT_TIMEOUT, "{op}");
    }
}

#[test]
fn an_upload_gets_an_allowance_by_its_size_and_never_more_than_the_largest_file() {
    let small = timeout_for(OP_DOCUMENTS_UPLOAD, &upload_with(1_000), 0);
    assert!(small >= DEFAULT_TIMEOUT && small < DEFAULT_TIMEOUT + Duration::from_millis(10), "{small:?}");
    // The largest file the house accepts: 25 116 672 bytes -> base64 33 488 896 + data-URL head.
    // Without a database the allowance is the content term plus the growth the upload itself adds.
    let biggest = timeout_for(OP_DOCUMENTS_UPLOAD, &upload_with(33_488_896 + 40), 0);
    assert!(biggest > Duration::from_secs(60) && biggest < Duration::from_secs(80), "{biggest:?}");
    let beyond = timeout_for(OP_DOCUMENTS_UPLOAD, &upload_with(60_000_000), 0);
    assert_eq!(beyond, timeout_for(OP_DOCUMENTS_UPLOAD, &upload_with(DOCUMENT_MAX_CONTENT_BYTES as usize), 0), "clamped to the row limit");
    let missing = timeout_for(OP_DOCUMENTS_UPLOAD, &serde_json::json!({}), 0);
    assert_eq!(missing, DEFAULT_TIMEOUT, "no content, no allowance");
}

#[test]
fn content_and_ocr_get_the_allowance_of_their_largest_case() {
    let content = timeout_for(OP_DOCUMENTS_CONTENT_GET, &serde_json::json!({ "documentId": "d" }), 0);
    assert_eq!(content, DEFAULT_TIMEOUT + Duration::from_millis(13_421));
    let ocr = timeout_for(OP_DOCUMENTS_SET_OCR, &serde_json::json!({ "documentId": "d", "expectedRevision": 1 }), 0);
    assert_eq!(ocr, Duration::from_secs(90));
    for d in [content, ocr, timeout_for(OP_DOCUMENTS_UPLOAD, &upload_with(DOCUMENT_MAX_CONTENT_BYTES as usize), 0)] {
        assert!(d <= Duration::from_secs(120), "no arbitrary huge deadline without a database: {d:?}");
    }
}

// R7B review (PP-12): the two writing document paths answer only after the durable save, and that
// save writes the WHOLE database. Their deadline therefore grows with the database the Primary sees
// on disk plus the growth of the upload (document row + its sync row), at `SAVE_FLOOR_BYTES_PER_SEC`.
#[test]
fn the_writing_document_paths_grow_with_the_database() {
    let len = 33_488_896u64 + 40;
    let db = 203_000_000u64;
    let at0 = timeout_for(OP_DOCUMENTS_UPLOAD, &upload_with(len as usize), 0);
    let at_db = timeout_for(OP_DOCUMENTS_UPLOAD, &upload_with(len as usize), db);
    assert_eq!(at_db - at0, Duration::from_millis(db * 1000 / SAVE_FLOOR_BYTES_PER_SEC), "exactly the database at the floor");
    let expected = DEFAULT_TIMEOUT
        + Duration::from_millis(len * DOCUMENT_UPLOAD_PASSES * 1000 / DOCUMENT_FLOOR_BYTES_PER_SEC)
        + Duration::from_millis((db + len * DOCUMENT_UPLOAD_GROWTH_COPIES) * 1000 / SAVE_FLOOR_BYTES_PER_SEC);
    assert_eq!(at_db, expected);
    // The measured round trip of the largest upload at a 203 MB database was 31.3 s (R7B review).
    // The new deadline keeps more than 3x of it; the old one (53.5 s) kept 1.7x.
    assert!(at_db >= Duration::from_millis(31_300 * 3), "{at_db:?}");
    let ocr0 = timeout_for(OP_DOCUMENTS_SET_OCR, &serde_json::json!({ "documentId": "d" }), 0);
    let ocr_db = timeout_for(OP_DOCUMENTS_SET_OCR, &serde_json::json!({ "documentId": "d" }), 400_000_000);
    assert_eq!(ocr_db - ocr0, Duration::from_secs(100), "OCR writes its text and saves the database too");
    let content_db = timeout_for(OP_DOCUMENTS_CONTENT_GET, &serde_json::json!({ "documentId": "d" }), 400_000_000);
    assert_eq!(content_db, DEFAULT_TIMEOUT + Duration::from_millis(13_421), "reading saves nothing");
    // Monotone in the database: a bigger database never shortens the deadline.
    let mut prev = Duration::ZERO;
    for mb in [0u64, 50, 100, 400, 1_000, 4_000] {
        let d = timeout_for(OP_DOCUMENTS_UPLOAD, &upload_with(1_000), mb * 1_000_000);
        assert!(d >= prev, "{mb} MB");
        prev = d;
    }
    assert_eq!(SAVE_FLOOR_BYTES_PER_SEC, 4_000_000);
    assert_eq!(DOCUMENT_UPLOAD_GROWTH_COPIES, 2);
}

#[test]
fn the_derivation_matches_the_renderer_contract() {
    let schema = include_str!("../../src/core/sync/sync-business-schema.json");
    assert!(schema.contains("33554432"), "the row limit the allowance is derived from");
    assert_eq!(DOCUMENT_MAX_CONTENT_BYTES, 33_554_432);
    let ocr = include_str!("../../src/core/ai/ocr-service.ts");
    assert!(ocr.contains("export const OCR_MAX_PIXELS = 12_000_000;"), "the OCR pixel cap the allowance is derived from");
    assert_eq!(OCR_MAX_PIXELS, 12_000_000);
    let routes = include_str!("sync/routes.rs");
    assert!(routes.contains("let deadline = crate::bridge::timeout_for(&req.op, &req.payload, db_bytes);"), "the route asks per command");
    assert!(routes.contains("let db_bytes = std::fs::metadata(&state.frontend_db_path).map(|m| m.len()).unwrap_or(0);"),
        "with the size of the database file the durable save writes");
    assert!(routes.contains(".submit_as(&identity, &claims.role, payload, deadline)"), "and waits exactly that long");
    assert!(!routes.contains("claims.role, payload, crate::bridge::DEFAULT_TIMEOUT"), "no fixed 20 s for every command any more");
}
