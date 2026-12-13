import { useEffect, useState } from 'react';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { Sidebar } from '@/components/layout/Sidebar';
import { Dashboard } from '@/pages/dashboard/Dashboard';
import { CustomerList } from '@/pages/customers/CustomerList';
import { CustomerDetail } from '@/pages/customers/CustomerDetail';
import { CustomerAccountPage } from '@/pages/customers/CustomerAccountPage';
import { WatchList } from '@/pages/watches/WatchList';
import { ProductDetail } from '@/pages/watches/ProductDetail';
import { OfferList } from '@/pages/offers/OfferList';
import { OfferDetail } from '@/pages/offers/OfferDetail';
import { InvoiceList } from '@/pages/invoices/InvoiceList';
import { InvoiceCreate } from '@/pages/invoices/InvoiceCreate';
import { InvoiceDetail } from '@/pages/invoices/InvoiceDetail';
import { RepairList } from '@/pages/repairs/RepairList';
import { RepairDetail } from '@/pages/repairs/RepairDetail';
import { RepairFlowTestPage } from '@/pages/admin/RepairFlowTestPage';
import { RepairReconcilePage } from '@/pages/admin/RepairReconcilePage';
import { ScrapTradeList } from '@/pages/scrap-trades/ScrapTradeList';
import { ScrapTradeNew } from '@/pages/scrap-trades/ScrapTradeNew';
import { ScrapTradeDetail } from '@/pages/scrap-trades/ScrapTradeDetail';
import { ConsignmentList } from '@/pages/consignments/ConsignmentList';
import { ConsignmentDetail } from '@/pages/consignments/ConsignmentDetail';
import { ConsignorDetail } from '@/pages/consignors/ConsignorDetail';
import { AgentList } from '@/pages/agents/AgentList';
import { AgentDetail } from '@/pages/agents/AgentDetail';
import { TransferDetail } from '@/pages/agents/TransferDetail';
import { MetalList } from '@/pages/metals/MetalList';
import { BulkMetalsPage } from '@/pages/bulk-metals/BulkMetalsPage';
import { OldStockPage } from '@/pages/stock/OldStockPage';
import { OpeningBalancesPage } from '@/pages/finance/OpeningBalancesPage';
import { OrderList } from '@/pages/orders/OrderList';
import { OrderCreate } from '@/pages/orders/OrderCreate';
import { OrderDetail } from '@/pages/orders/OrderDetail';
import { DocumentList } from '@/pages/documents/DocumentList';
import { TaskList } from '@/pages/tasks/TaskList';
import { AnalyticsPage } from '@/pages/analytics/AnalyticsPage';
import { DebtsPage } from '@/pages/debts/DebtsPage';
import { ReceivablesPage } from '@/pages/receivables/ReceivablesPage';
import { EmployeeList } from '@/pages/employees/EmployeeList';
import { EmployeeDetail } from '@/pages/employees/EmployeeDetail';
import { AIPage, AI_PAGE_PRIMARY_ONLY } from '@/pages/ai/AIPage';
import { CreditNoteList } from '@/pages/credit-notes/CreditNoteList';
import { CreditNoteDetail } from '@/pages/credit-notes/CreditNoteDetail';
import { SupplierList } from '@/pages/suppliers/SupplierList';
import { SupplierDetail } from '@/pages/suppliers/SupplierDetail';
import { ExpenseList } from '@/pages/expenses/ExpenseList';
import { PayablesPage } from '@/pages/payables/PayablesPage';
import { PurchaseList } from '@/pages/purchases/PurchaseList';
import { PurchaseCreate } from '@/pages/purchases/PurchaseCreate';
import { PurchaseDetail } from '@/pages/purchases/PurchaseDetail';
// PURCHASE-EDIT Phase 2 — einen bestehenden Einkauf berichtigen (eigene Maske, EINE Buchung).
import { PurchaseEdit } from '@/pages/purchases/PurchaseEdit';
import { BankingPage } from '@/pages/banking/BankingPage';
import { PartnersPage } from '@/pages/partners/PartnersPage';
import { ProductionPage } from '@/pages/production/ProductionPage';
import { ProductionDetail } from '@/pages/production/ProductionDetail';
import { BusinessReportsPage } from '@/pages/reports/BusinessReportsPage';
import { ReconciliationPage } from '@/pages/reports/ReconciliationPage';
import { BackfillPage } from '@/pages/reports/BackfillPage';
import { LoginPage } from '@/pages/auth/LoginPage';
import { OnboardingPage } from '@/pages/auth/OnboardingPage';
import { SettingsPage } from '@/pages/settings/SettingsPage';
// CENTRAL-UI-PARITY R2B — die ehrliche Antwort fuer die drei Flaechen, die an der MASCHINE
// haengen statt an der Geschaeftsansicht. Sie steht hier an der Wegkreuzung, nicht in den
// Seiten selbst: so bekommt keine Seite eine zweite Fassung, und es bleibt bei EINER Stelle,
// an der ueberhaupt zwischen Haupt- und Nebenrechner unterschieden wird.
import { PrimaryOnlyNotice } from '@/components/shared/PrimaryOnlyNotice';
import { ImportPage } from '@/pages/settings/ImportPage';
import { LedgerDebugPage } from '@/pages/settings/LedgerDebugPage';
import { GlobalSearch } from '@/components/shared/GlobalSearch';
import { UpdateBanner } from '@/components/shared/UpdateBanner';
import { ErrorBoundary } from '@/components/shared/ErrorBoundary';
import { SyncDuplicateGuard } from '@/components/sync/SyncDuplicateGuard';
import { initDatabase, flushDatabase, flushDatabaseSync, saveDatabaseDurably, getLastPersistedDbBytes } from '@/core/db/database';
// DATA-ROOT-B1a — die Erstlauf-Weiche und ihre eine, nichts veraendernde Frage.
import { isFirstRunPending } from '@/core/lifecycle/first-run';
import { isClientMode, clientConfig, setClientToken } from '@/core/bridge/client-mode';
// MULTI-BRANCH Stufe 4 — Nur-Lesen-Prozess einer anderen Filiale: dieselbe Oberfläche, eigene Eingangstür.
import { isFilialansicht } from '@/core/filialansicht/modus';
import { FilialansichtTor } from '@/components/filialansicht/FilialansichtTor';
import { FilialansichtLeiste } from '@/components/filialansicht/FilialansichtLeiste';
import { authService } from '@/core/auth/auth';
// CENTRAL-UI-PARITY — auf PC2 entsteht die Sitzung aus dem geprueften Ausweis statt aus einer
// Benutzertabelle, die es dort nicht gibt.
import { installClientSession, refreshClientSessionContext } from '@/core/auth/client-session';
import { ClientShell } from '@/components/startup/ClientShell';
import { PendingSavesBar } from '@/components/shared/PendingSavesBar';
import { PrimaryReachabilityBar } from '@/components/shared/PrimaryReachabilityBar';
import { FirstRunGate } from '@/components/startup/FirstRunGate';
import { prepareAndCloseApplication, createSingleFlight, type CloseStatus } from '@/core/lifecycle/close-orchestration';
import { isRelaunchApproved, withTimeout, syncIdleBudgetMs, flushBudgetMs } from '@/core/lifecycle/relaunch-coordinator';
import { prepareAndReloadApplication, createSingleFlight as createReloadSingleFlight, type ReloadStatus } from '@/core/lifecycle/reload-orchestration';
import { useAuthStore } from '@/stores/authStore';
import { initAutomation } from '@/core/automation/automation-handlers';

let automationsRegistered = false;

// M5-B — Event-Name der nativen WebView2-Reload-Bruecke. MUSS exakt mit src-tauri/src/lib.rs
// (NATIVE_RELOAD_EVENT) uebereinstimmen: die native Bruecke unterdrueckt F5/Ctrl+R und sendet
// dieses Event, woraufhin wir hier den durablen Save-vor-Reload-Flow fahren.
const NATIVE_RELOAD_EVENT = 'm5-native-reload-requested';

// M4-A/M5 — Overlay für den kontrollierten App-Close ODER Reload: erst "Saving data…", bei
// Persistenzfehler eine sichtbare Fehlermeldung (App bleibt offen). Der Retry-Hinweis ist
// mode-spezifisch, damit ein Reload-Fehler nicht "close again" sagt.
function CloseOverlay({ status, mode = 'close' }: { status: CloseStatus | null; mode?: 'close' | 'reload' }) {
  if (!status) return null;
  const isError = status.kind === 'error';
  const retryHint = mode === 'reload'
    ? 'The app stays open. Please try reloading again.'
    : 'The app stays open. Please close again to retry.';
  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 99999,
      background: 'rgba(15,15,16,0.72)', backdropFilter: 'blur(2px)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
    }} role="status" aria-live="assertive">
      <div style={{
        background: '#1A1A1F', color: '#FFFFFF', border: '1px solid ' + (isError ? 'rgba(220,38,38,0.5)' : '#2A2A30'),
        borderRadius: 12, padding: '22px 26px', minWidth: 320, maxWidth: 440,
        boxShadow: '0 12px 40px rgba(0,0,0,0.5)', textAlign: 'center',
      }}>
        {isError ? (
          <>
            <div style={{ fontSize: 14, fontWeight: 600, color: '#DC2626', marginBottom: 8 }}>Save failed</div>
            <div style={{ fontSize: 12, color: '#B8B8C0', marginBottom: 6 }}>{status.message.slice(0, 200)}</div>
            <div style={{ fontSize: 12, color: '#8E8E97' }}>{retryHint}</div>
          </>
        ) : (
          <div style={{ fontSize: 14, color: '#FFFFFF' }}>Saving data. Please wait …</div>
        )}
      </div>
    </div>
  );
}

/** MULTI-BRANCH Stufe 4 — Seiten, die im Nur-Lesen-Fenster nicht zur Verfügung stehen (wie auf PC2). */
const NUR_LESEN_ROUTEN: ReadonlyArray<readonly [string, string]> = [
  ['/settings', 'Settings'], ['/import', 'Import'], ['/ai', 'AI'], ['/ledger-backfill', 'Ledger backfill'],
  ['/admin/reconcile', 'Repair reconcile'], ['/admin/repair-flow-test', 'Repair flow test'], ['/ledger-debug', 'Ledger debug'],
];

export default function App() {
  const [dbReady, setDbReady] = useState(false);
  // DATA-ROOT-B1a — bevor irgendetwas geoeffnet wird: steht die Entscheidung ueber den Datenort
  // noch aus? `null` heisst "noch nicht gefragt" und haelt den Start an — sonst liefe
  // `initDatabase()` los und legte genau die leere Datenbank an, die die Frage beantworten wuerde.
  const [firstRun, setFirstRun] = useState<boolean | null>(null);
  // CENTRAL-C2 — im Client-Modus gibt es keine lokale Datenbank, auf deren Bereitschaft man warten
  // koennte; "bereit" heisst hier nur: die Weiche ist gefallen.
  const [clientReady, setClientReady] = useState(false);
  const [dbError, setDbError] = useState<string | null>(null);
  const [needsOnboarding, setNeedsOnboarding] = useState(false);
  const [closeStatus, setCloseStatus] = useState<CloseStatus | null>(null); // M4-A: App-Close-Overlay
  const [reloadStatus, setReloadStatus] = useState<ReloadStatus | null>(null); // M5: Reload-Overlay
  const { session, initialize } = useAuthStore();

  useEffect(() => {
    let cancelled = false;
    // DATA-ROOT-B1a — zuerst die Frage, dann erst irgendetwas oeffnen. Steht die Entscheidung ueber
    // den Datenort noch aus, passiert hier NICHTS weiter: keine Datenbank, keine Stores, keine
    // Automatisierung, kein Sync. `initDatabase()` wuerde sonst die leere Datenbank anlegen, die
    // die Frage stillschweigend beantwortet.
    // CENTRAL-C2 — die Client-Weiche kommt VOR der Erstlauf-Frage. Ein Rechner, der ausdruecklich
    // eine Oberflaeche an einem anderen Server ist, hat keinen Datenort und braucht keinen: er
    // darf weder gefragt werden noch etwas anlegen. `initDatabase()` wird hier nie erreicht.
    // MULTI-BRANCH — kein Erstlauf, keine eigene Datenbank, keine Automatik: das Tor öffnet den Abzug.
    if (isFilialansicht()) { setFirstRun(false); return () => { cancelled = true; }; }
    if (isClientMode()) {
      setFirstRun(false);
      // CENTRAL-UI-PARITY — liegt bereits ein Ausweis vor, wird daraus die Sitzung gebaut und die
      // NORMALE Anwendung gestartet. Ohne Ausweis bleibt es bei der Verbinden-/Anmeldeoberflaeche.
      const token = clientConfig()?.token;
      if (token && installClientSession(token)) {
        initialize();
        // Beschriftung der Filiale kommt vom Primary, nicht aus einer Vermutung.
        void refreshClientSessionContext().then(() => initialize());
      } else if (token) {
        // POST-PARITY R7B PP-5 — ein Ausweis, aus dem keine Sitzung entsteht, ist unbrauchbar: er
        // wird verworfen (samt Sitzung), und es geht zur Anmeldung. Kein halber Zwischenzustand.
        setClientToken(null);
      }
      setClientReady(true);
      return () => { cancelled = true; };
    }
    isFirstRunPending().then((pending) => {
      if (cancelled) return;
      setFirstRun(pending);
      if (!pending) bootDatabase();
    });
    return () => { cancelled = true; };

    function bootDatabase() {
    initDatabase()
      .then(async () => {
        setDbReady(true);
        // Check if onboarding is needed (Tauri fresh install)
        try {
          const { getDatabase: getDb } = await import('@/core/db/database');
          const db = getDb();
          const r1 = db.exec("SELECT value FROM settings WHERE branch_id = 'branch-main' AND key = 'onboarding.done'");
          const r2 = db.exec("SELECT value FROM settings WHERE branch_id = 'branch-main' AND key = 'company.name'");
          const companyName = r2.length > 0 && r2[0].values.length > 0 ? r2[0].values[0][0] as string : '';
          if ((r1.length === 0 || r1[0].values.length === 0) && !companyName) {
            setNeedsOnboarding(true);
          }
        } catch { /* ignore */ }
        // POST-PARITY R7B PP-5 — eine gespeicherte Sitzung gilt hier nur, wenn DIESE Datenbank sie
        // ausgestellt hat (war der Rechner vorher PC2, liegt dort womöglich eine fremde).
        // Scheitert die Prüfung, gilt die gespeicherte Sitzung NICHT als bestätigt → Anmeldung.
        try { authService.verifyStoredSession(); } catch (e) { authService.discardStoredSession(`check-threw (${e instanceof Error ? e.name : 'error'})`); }
        initialize();
        // CENTRAL-C1 — erst HIER meldet sich die Kommandobruecke als bereit: die Datenbank ist
        // offen und die Stores sind geladen. Vorher weist Rust jede Anfrage mit einer Begruendung
        // ab, statt ein Ereignis an ein Fenster zu schicken, das noch nichts ausfuehren kann.
        // Nach einem Neuladen laeuft das erneut und meldet eine NEUE Generation an; alles, was
        // fuer das vorige Fenster offen war, hat Rust dann bereits abgeschlossen.
        import('@/core/bridge/bridge-listener')
          .then((m) => m.startBridgeWithTauri())
          .catch((e) => console.warn('[bridge] not started:', e));
        if (!automationsRegistered) {
          initAutomation();
          // POST-PARITY R7B PP-4 — faellige Dauerauftraege auch bei laufendem Primary (Tageswechsel).
          import('@/core/payables/recurring-scheduler').then(m => m.startRecurringExpenseScheduler())
            .catch((e) => console.warn('[recurring-expense] scheduler not started:', e));
          // Auto-configure LAN sync on Tauri desktop (become server if first, else client)
          import('@/core/sync/auto-lan').then(lan => { lan.autoLanSetup().catch(() => {}); });
          // Start sync if already configured (after manual setup or re-open)
          import('@/core/sync/sync-service').then(sync => {
            if (sync.isSyncConfigured()) sync.startAutoSync();
          });
          automationsRegistered = true;
        }
      })
      .catch(err => {
        console.error('DB init failed:', err);
        // CENTRAL-C6-P1 — der eine Fall, in dem eine Datenbank DA ist, sich aber nicht oeffnen
        // laesst. Frueher lief die Anwendung hier mit einem frischen, leeren Bestand weiter und
        // ueberschrieb den vorhandenen beim naechsten Speichern. Jetzt endet der Start hier, die
        // Datei bleibt unangetastet — und der Text sagt, was zu tun ist, statt einen Fehlercode
        // zu zeigen. Wiederhergestellt wird NICHTS von selbst: das bleibt der bestehende,
        // ausdrueckliche Weg ueber Sicherung/Wiederherstellung.
        const recovery = String((err as { code?: string })?.code) === 'DB_RECOVERY_REQUIRED';
        setDbError(recovery
          ? 'Die vorhandene Datenbank konnte nicht geoeffnet werden. Es wurde NICHTS geaendert und '
            + 'keine neue Datenbank angelegt — Ihre Datei liegt unveraendert an ihrem Platz. '
            + 'Bitte stellen Sie die letzte Sicherung wieder her oder wenden Sie sich an den Support, '
            + 'bevor Sie weiterarbeiten.'
          : String(err));
      });
    }
  }, [initialize]);

  // Persistence-Flush vor App-Close. Ohne diesen Hook kann der OS-Kill
  // einen pending writeFile abschneiden und der letzte saveDatabase()-Call
  // ist dann nie auf der Platte gelandet.
  useEffect(() => {
    const isTauri = !!(window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;

    // MULTI-BRANCH — der Nur-Lesen-Prozess hat nichts zu sichern: das Fenster schließt normal.
    if (isTauri && !isFilialansicht()) {
      let unlisten: (() => void) | null = null;
      let cancelled = false;
      // M4-A/M4-A1 — kontrollierter Close via prepareAndCloseApplication. Single-Flight (Regel C)
      // einmal binden: mehrere X-Klicks teilen denselben Lauf. Reihenfolge: Status → UI-Turn →
      // Sync pausieren → laufenden Sync abwarten → durabler Flush → Window-Close. Bei Sync-Warte-
      // oder Persistenzfehler KEIN Close, KEIN Hard-Exit — App bleibt offen, Fehler sichtbar,
      // Sync wird kontrolliert wieder freigegeben, Retry moeglich (Regeln A/B).
      const runClose = createSingleFlight(async () => {
        const sync = await import('@/core/sync/sync-service');
        await prepareAndCloseApplication({
          setStatus: (s) => setCloseStatus(s),
          // Regel E: dem UI einen Event-Loop-Turn geben, damit das Save-Overlay erscheint, BEVOR
          // der (potenziell blockierende) db.export()/Flush startet. Bewusst setTimeout(0) statt
          // requestAnimationFrame: rAF feuert bei minimiertem/verstecktem Fenster (document.hidden)
          // nicht — ein Close darf dann NICHT haengen. setTimeout(0) laeuft als Macrotask nach dem
          // (auto-gebatchten) React-Commit → das Overlay ist gerendert.
          yieldToRender: () => new Promise<void>((r) => setTimeout(r, 0)),
          // Regel D: neue Sync-Laeufe (Timer UND manuell) pausieren — Lifecycle-Vertrag in
          // sync-service; M2-Batch-/Durable-Save-/Cursor-Semantik bleibt unangetastet.
          stopBackgroundWrites: () => sync.pauseAutoSync(),
          // Auf einen BEREITS laufenden syncNow() warten, damit dessen DB-Writes im finalen Flush
          // landen (er schliesst alle Writes + Store-Reloads vor der Promise-Aufloesung ab).
          // SHUTDOWN-FINAL — BOUNDED: ein gegen einen toten/haengenden Server steckengebliebener Sync darf
          // den X-Close nicht mehr unbegrenzt haengen lassen. Timeout → sichtbarer Abbruch (Overlay 'error'),
          // App bleibt offen, KEIN Hard-Exit, KEINE zweite PID (der Close spawnt nie einen Prozess).
          // POST-PARITY R7B PP-12 — die Frist kennt die Datenbankgröße: ein laufender Abgleich speichert die
          // ganze Datei bis zu zweimal; bei 518 MB lief die feste 8-s-Frist ab und das Beenden brach ab.
          waitForPendingOperations: () =>
            withTimeout(sync.waitForSyncIdle(), syncIdleBudgetMs(getLastPersistedDbBytes()), 'flushing'),
          // Persistenzbarriere: schliesst alle angeforderten Writes ab und WIRFT bei Fehler (kein Schlucken).
          // Ebenfalls bounded, damit ein haengender Flush den Close nicht blockiert.
          flushPendingDatabaseWrites: () => withTimeout(flushDatabase(), flushBudgetMs(getLastPersistedDbBytes()), 'flushing'),
          // M4-D: finaler Abschluss vollstaendig nativ. Rust stoppt den Sync-Server und beendet den
          // Prozess via AppHandle::exit(0) — KEIN win.destroy(), KEIN Webview-setTimeout(proc.exit).
          // Im Erfolgsfall stirbt der Prozess → dieser invoke loest nie auf (normaler Exit-Pfad, KEIN
          // Fehlerdialog). Nur ein Finalizer-Fehler VOR dem Exit wirft → Overlay 'error' + Retry.
          closeWindow: async () => {
            const core = await import('@tauri-apps/api/core');
            await core.invoke('finalize_application_shutdown');
          },
          // Bei Fehler: Pause aufheben + genau EIN Auto-Sync-Timer wieder starten; App bleibt offen.
          resumeBackgroundWrites: () => sync.resumeAutoSync(),
        });
      });
      import('@tauri-apps/api/window').then(async (mod) => {
        if (cancelled) return;
        const win = mod.getCurrentWindow();
        unlisten = await win.onCloseRequested(async (event) => {
          // POST-RELEASE-SHUTDOWN: an APPROVED coordinated relaunch already flushed durably and stopped
          // the LAN server; the request_restart CloseRequested must pass STRAIGHT THROUGH (no
          // preventDefault, no second controlled shutdown) so the process reaches RuntimeRunEvent::Exit
          // and the single-instance mutex is released before the replacement spawns. Checked
          // SYNCHRONOUSLY (static import) because preventDefault must run before any await.
          if (isRelaunchApproved()) return; // let the window close + process restart proceed
          event.preventDefault(); // wir kontrollieren den Close selbst
          try {
            await runClose();
          } catch (err) {
            // Fehler ist bereits als closeStatus 'error' sichtbar; App bleibt offen (kein Hard-Exit).
            console.warn('[App] close aborted (persist failed):', err instanceof Error ? err.message : String(err));
          }
        });
      });
      return () => { cancelled = true; if (unlisten) unlisten(); };
    }

    // Browser-Fallback: beforeunload + pagehide. Async laeuft hier nicht durch,
    // also synchroner localStorage-Flush.
    const handler = () => { flushDatabaseSync(); };
    window.addEventListener('beforeunload', handler);
    window.addEventListener('pagehide', handler);
    return () => {
      window.removeEventListener('beforeunload', handler);
      window.removeEventListener('pagehide', handler);
    };
  }, []);

  // M5 / M5-B — Reload/Refresh-Persistenz. Ein nativer Reload (F5 / Ctrl+R) im Tauri-Webview wuerde
  // pending In-Memory-Aenderungen (z.B. gerade gesyncte Uploads) verlieren: initDatabase() liest die
  // DB-Datei neu von der Platte, und flushDatabaseSync() ist unter Tauri ein No-op (beforeunload kann
  // keinen async Save abwarten). Ein reiner JS-keydown-Interceptor griff hier NICHT — WebView2 feuert
  // den Reload-Accelerator nativ, bevor/statt der DOM-keydown das Frontend erreicht; preventDefault()
  // bleibt wirkungslos (empirisch belegt, M5-A1). Deshalb M5-B: die native WebView2-Bruecke (src-tauri)
  // unterdrueckt F5/Ctrl+R synchron auf COM-Ebene (AcceleratorKeyPressed → SetHandled(true)) und meldet
  // den Reload-Wunsch als Tauri-Event. HIER hoeren wir genau dieses Event ab und fahren den durablen
  // Save-vor-Reload-Flow. Nur unter Tauri (im Browser-Dev bleibt F5 der normale HMR-Reload). Der
  // Listener wird frueh — vor Login/Onboarding/Loading — registriert, damit er auf allen Screens greift.
  useEffect(() => {
    const isTauri = !!(window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    if (!isTauri || isFilialansicht()) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    // Single-Flight (produktiver Helper) einmal binden: schnelle Doppel-F5 starten keine zweite Kette.
    const runReload = createReloadSingleFlight(async () => {
      const sync = await import('@/core/sync/sync-service');
      await prepareAndReloadApplication({
        setStatus: (s) => setReloadStatus(s),
        // Regel E: ein Event-Loop-Turn, damit das Save-Overlay erscheint (setTimeout(0), nicht rAF
        // — rAF feuert bei verstecktem Fenster nicht).
        yieldToRender: () => new Promise<void>((r) => setTimeout(r, 0)),
        pauseBackgroundWrites: () => sync.pauseAutoSync(),         // M4-A1: neue Sync-Laeufe pausieren
        // SHUTDOWN-FINAL — BOUNDED wie Close/Restore: ein haengender Sync darf den Reload nicht blockieren.
        waitForPendingOperations: () =>
          withTimeout(sync.waitForSyncIdle(), syncIdleBudgetMs(getLastPersistedDbBytes()), 'flushing'),  // laufenden Sync abwarten (bounded, nach Größe)
        durableSave: saveDatabaseDurably,                          // M2: frischer db.export + persist, wirft bei Fehler/aktiver Tx
        reloadApplication: () => window.location.reload(),         // nur nach bestaetigter Persistenz
        resumeBackgroundWrites: () => sync.resumeAutoSync(),       // bei Fehler: Sync wieder freigeben
      });
    });
    // Die native Bruecke sendet dieses Event, NACHDEM sie den nativen Reload unterdrueckt hat.
    import('@tauri-apps/api/event').then(async (mod) => {
      if (cancelled) return;
      unlisten = await mod.listen(NATIVE_RELOAD_EVENT, () => {
        runReload().catch((err) => {
          // Fehler ist bereits als reloadStatus 'error' sichtbar; App bleibt offen (KEIN Reload).
          console.warn('[App] reload aborted (persist failed):', err instanceof Error ? err.message : String(err));
        });
      });
    });
    return () => { cancelled = true; if (unlisten) unlisten(); };
  }, []);

  // Recurring-Expense Generator: catch-up bei jedem Session-Wechsel / App-Start.
  // Laeuft erst nachdem session vorliegt (currentBranchId greift auf Session zu).
  // R7B PP-4 — in der Schreibreihenfolge und durabel (vorher lief er hier an der Warteschlange vorbei);
  // den Tageswechsel bei laufendem Primary uebernimmt der Taktgeber (`recurring-scheduler`).
  useEffect(() => {
    if (!dbReady || !session || isFilialansicht()) return;
    import('@/core/payables/payables-save').then(m => m.runDueGeneratorOnPrimary())
      .catch((e) => console.warn('[recurring-expense] startup generator failed:', e));
  }, [dbReady, session?.branchId]);

  // CENTRAL-UI-PARITY — im Client-Modus fuehrt `ClientShell` nur noch zum Server und meldet an.
  // Danach laeuft DIESELBE Anwendung wie am Primary: dieselben Routen, dieselbe Seitenleiste,
  // dieselben Seiten. Was fehlt, ist ausschliesslich die eigene Datenbank — die Stores holen
  // ihren Stand ueber die geprueften Store-Auskuenfte vom Primary.
  const clientMode = isClientMode();
  const filial = isFilialansicht();
  if (filial && !dbReady) return <FilialansichtTor onReady={() => { setDbReady(true); initialize(); }} />;
  if (clientMode) {
    if (!clientReady) return null;
    if (!session) {
      return <ClientShell onSignedIn={() => {
        const t = clientConfig()?.token;
        if (t && installClientSession(t)) {
          initialize();
          void refreshClientSessionContext().then(() => initialize());
          return true;
        }
        setClientToken(null);
        return false;
      }} />;
    }
  }

  // Solange die Frage offen ist — oder noch gestellt wird — gibt es keine App, nur die Weiche.
  if (!clientMode && firstRun === null) return null;
  if (!clientMode && firstRun) return <FirstRunGate />;

  if (!clientMode && !dbReady) {
    return (
      <div className="flex items-center justify-center" style={{ height: '100vh', width: '100vw', background: '#F2F7FA' }}>
        <div className="text-center">
          <h1 className="font-display gold-gradient" style={{ fontSize: 28, letterSpacing: '0.25em', marginBottom: 16 }}>LATAIF</h1>
          {dbError ? (
            <p style={{ color: '#AA6E6E', fontSize: 13, marginTop: 16, maxWidth: 400 }}>{dbError}</p>
          ) : (
            <div className="animate-shimmer" style={{ width: 120, height: 1, margin: '0 auto', borderRadius: 1 }} />
          )}
        </div>
      </div>
    );
  }

  if (!clientMode && needsOnboarding) return <OnboardingPage onComplete={() => setNeedsOnboarding(false)} />;
  if (!session) return <LoginPage />;

  return (
    <BrowserRouter>
      <div className="app-layout" style={{ background: '#F2F7FA' }}>
        <CloseOverlay status={closeStatus ?? reloadStatus} mode={closeStatus ? 'close' : 'reload'} />
        <GlobalSearch />
        {!filial && <UpdateBanner />}
        {filial && <FilialansichtLeiste />}
        {clientMode && <PendingSavesBar />}
        {clientMode && <PrimaryReachabilityBar />}
        {!filial && <SyncDuplicateGuard />}
        <Sidebar />
        <ErrorBoundary>
        <Routes>
          {/* MULTI-BRANCH Stufe 4 — im Nur-Lesen-Fenster zeigen Seiten, die schreiben oder diese Maschine ändern, den
              Hinweis. Sie stehen VOR den normalen Routen: bei gleichem Pfad gewinnt die frühere. */}
          {filial && NUR_LESEN_ROUTEN.map(([pfad, titel]) => (
            <Route key={pfad} path={pfad} element={<PrimaryOnlyNotice title={titel} reason="" />} />
          ))}
          <Route path="/" element={<Dashboard />} />
          <Route path="/clients" element={<CustomerList />} />
          <Route path="/clients/:id" element={<CustomerDetail />} />
          <Route path="/clients/:id/account" element={<CustomerAccountPage />} />
          <Route path="/collection" element={<WatchList />} />
          <Route path="/collection/:id" element={<ProductDetail />} />
          <Route path="/offers" element={<OfferList />} />
          <Route path="/offers/:id" element={<OfferDetail />} />
          <Route path="/invoices" element={<InvoiceList />} />
          <Route path="/invoices/new" element={<InvoiceCreate />} />
          <Route path="/invoices/:id/edit" element={<InvoiceCreate />} />
          <Route path="/invoices/:id" element={<InvoiceDetail />} />
          <Route path="/repairs" element={<RepairList />} />
          <Route path="/repairs/:id" element={<RepairDetail />} />
          <Route path="/admin/repair-flow-test" element={clientMode ? (
            <PrimaryOnlyNotice
              title="Repair flow test"
              reason="This developer tool writes test records straight into the database. It only runs on the main computer."
            />
          ) : <RepairFlowTestPage />} />
          <Route path="/admin/reconcile" element={clientMode ? (
            <PrimaryOnlyNotice title="Repair reconcile" reason="This maintenance tool audits and repairs ledger entries in the database. It only runs on the main computer." />
          ) : <RepairReconcilePage />} />
          <Route path="/scrap-trades" element={<ScrapTradeList />} />
          <Route path="/scrap-trades/new" element={<ScrapTradeNew />} />
          <Route path="/scrap-trades/:id" element={<ScrapTradeDetail />} />
          <Route path="/consignments" element={<ConsignmentList />} />
          <Route path="/consignments/:id" element={<ConsignmentDetail />} />
          <Route path="/consignors/:id" element={<ConsignorDetail />} />
          <Route path="/agents" element={<AgentList />} />
          <Route path="/agents/:id" element={<AgentDetail />} />
          <Route path="/transfers/:id" element={<TransferDetail />} />
          <Route path="/metals" element={<MetalList />} />
          <Route path="/bulk-metals" element={<BulkMetalsPage />} />
          {/* OLD STOCK — Eröffnungsvorschau und Abstimmungsliste (nur lesen, nur Owner; Primary und PC2). */}
          <Route path="/old-stock" element={<OldStockPage />} />
          {/* OPENING BALANCES — Abstimmungsliste der Eröffnungsposten von Kunden/Lieferanten (nur lesen, nur Owner). */}
          <Route path="/opening-balances" element={<OpeningBalancesPage />} />
          <Route path="/orders" element={<OrderList />} />
          <Route path="/orders/new" element={<OrderCreate />} />
          <Route path="/orders/:id" element={<OrderDetail />} />
          <Route path="/documents" element={<DocumentList />} />
          <Route path="/tasks" element={<TaskList />} />
          {/* CENTRAL-UI-PARITY R2C — die Auswertung ist jetzt dieselbe Seite auf beiden
              Rechnern: ihre Rechnung liegt in einer gemeinsamen Ladefunktion, und der Client
              holt das fertige Ergebnis mit EINER Auskunft. */}
          <Route path="/analytics" element={<AnalyticsPage />} />
          <Route path="/debts" element={<DebtsPage />} />
          <Route path="/receivables" element={<ReceivablesPage />} />
          <Route path="/employees" element={<EmployeeList />} />
          <Route path="/employees/:id" element={<EmployeeDetail />} />
          <Route path="/suppliers" element={<SupplierList />} />
          <Route path="/suppliers/:id" element={<SupplierDetail />} />
          <Route path="/purchases" element={<PurchaseList />} />
          <Route path="/purchases/new" element={<PurchaseCreate />} />
          <Route path="/purchases/:id" element={<PurchaseDetail />} />
          <Route path="/purchases/:id/edit" element={<PurchaseEdit />} />
          <Route path="/expenses" element={<ExpenseList />} />
          <Route path="/payables" element={<PayablesPage />} />
          <Route path="/banking" element={<BankingPage />} />
          <Route path="/partners" element={<PartnersPage />} />
          <Route path="/production" element={<ProductionPage />} />
          <Route path="/production/:id" element={<ProductionDetail />} />
          <Route path="/business-reports" element={<BusinessReportsPage />} />
          {/* CENTRAL-UI-PARITY R2D — die Abstimmung ist eine buchhalterische AUSKUNFT und
              laeuft jetzt auf beiden Rechnern. Nur das Reparieren bleibt am Hauptrechner: die
              Storno-Schaltflaeche erscheint dort nicht, wo sie nichts tun koennte. */}
          <Route path="/reconciliation" element={<ReconciliationPage />} />
          <Route path="/ledger-backfill" element={clientMode ? (
            <PrimaryOnlyNotice title="Ledger backfill" reason="Backfilling writes ledger entries into the database. It only runs on the main computer." />
          ) : <BackfillPage />} />
          <Route path="/credit-notes" element={<CreditNoteList />} />
          <Route path="/credit-notes/:id" element={<CreditNoteDetail />} />
          {/* POST-PARITY R7B PP-3 — der KI-Assistent rechnet mit dem Schlüssel und den Daten des
              Primary; auf PC2 sagt die Route das, statt nach der ersten Frage zu scheitern. */}
          <Route path="/ai" element={clientMode ? (
            <PrimaryOnlyNotice title="AI" reason={AI_PAGE_PRIMARY_ONLY} />
          ) : <AIPage />} />
          <Route path="/settings" element={clientMode ? (
            <PrimaryOnlyNotice
              title="Settings"
              reason="Settings change this machine: data location, backups, updates, users and maintenance. They only work where the database lives, so open them on the main computer."
            />
          ) : <SettingsPage />} />
          {/* CENTRAL-UI-PARITY R6B — der Excel-Import legt Artikel an und sichert vorher die
              Datenbank DIESES Rechners. Ohne eigene Datenbank gibt es beides nicht: die Route
              sagt es, statt eine lokale Sicherung zu versuchen und „0 imported" zu melden. */}
          <Route path="/import" element={clientMode ? (
            <PrimaryOnlyNotice title="Import" reason="The Excel import creates items and backs up the database first. It runs where the database lives, so open it on the main computer." />
          ) : <ImportPage />} />
          <Route path="/ledger-debug" element={clientMode ? (
            <PrimaryOnlyNotice title="Ledger debug" reason="This diagnostic view reads raw ledger rows from the database. Open it on the main computer." />
          ) : <LedgerDebugPage />} />
        </Routes>
        </ErrorBoundary>
      </div>
    </BrowserRouter>
  );
}
