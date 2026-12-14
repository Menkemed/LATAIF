// ═════════════════════════════════════════════════════════════════════
// B1.2 — Bearbeitungsmasken Kunde, Lieferant, Auftrag: Neuladen verwirft keine Eingaben mehr.
// Vorher setzte `useEffect(() => setForm({ ...record }), [record])` die offene Maske bei JEDEM Neuladen (eigene Handlung,
// Abgleich, anderer Rechner — der Laden liefert immer frische Objekte) komplett zurück.
// Beweist die reine Regel (`core/forms/edit-draft.ts`) in Reacts Warteschlangen-Reihenfolge und die Verdrahtung.
// Run: node test/forms/edit-draft.test.ts
// ═════════════════════════════════════════════════════════════════════
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), '..', '..');
const D = await import('../../src/core/forms/edit-draft.ts');
type W = Record<string, unknown>;

let PASS = 0; const fails: string[] = [];
const ok = (c: unknown, m: string): void => { if (c) PASS++; else { fails.push(m); console.log('  x ' + m); } };
const lauf = (start: W, updates: Array<W | ((x: W) => W)>): W => updates.reduce<W>((s, u) => (typeof u === 'function' ? u(s) : u), start);

const kunde: W = { id: 'c1', firstName: 'Ali', lastName: 'Hassan', phone: '+97333000000', email: '', notes: '', vipLevel: 1, preferences: ['Rolex'], revision: 3, updatedAt: 'T1' };
const basis = { ...kunde };
/** Der alte Effekt: jedes Neuladen ersetzt die Maske durch den Datensatz. */
const altReload = (frisch: W) => ({ ...frisch });

// D1 sofortige Eingabe, dann lädt der Laden (gleicher Stand, neue Referenz)
{
  const getippt = { ...kunde, notes: 'ruft morgen an' };
  ok(lauf(kunde, [getippt, altReload({ ...kunde })]).notes === '', 'D1a Nachweis der Ursache: das alte Neuladen verwirft die Eingabe');
  ok(lauf(kunde, [getippt, D.rebaseDraftUpdater({ ...kunde }, basis)]).notes === 'ruft morgen an', 'D1b neu: die Eingabe bleibt');
}
// D2 verzögertes Laden nach mehreren schnellen Änderungen
{
  const a = { ...kunde, phone: '+97333111111' }, b = { ...a, email: 'ali@x.bh' }, c = { ...b, vipLevel: 3, preferences: ['Rolex', 'Cartier'] };
  const r = lauf(kunde, [a, b, c, D.rebaseDraftUpdater({ ...kunde }, basis)]);
  ok(r.phone === '+97333111111' && r.email === 'ali@x.bh' && r.vipLevel === 3 && JSON.stringify(r.preferences) === '["Rolex","Cartier"]', 'D2 alle schnellen Änderungen bleiben (Text, Zahl, Auswahl, Liste)');
}
// D3 Hintergrundaktualisierung eines anderen Feldes: kommt an, Eingabe bleibt
{
  const frisch = { ...kunde, lastName: 'Al-Hassan', revision: 4, updatedAt: 'T2' };
  const r = lauf(kunde, [{ ...kunde, notes: 'meins' }, D.rebaseDraftUpdater(frisch, basis)]);
  ok(r.notes === 'meins' && r.lastName === 'Al-Hassan' && r.revision === 4 && r.updatedAt === 'T2', 'D3 frisches Feld, Fassung und Stand kommen an; die Eingabe bleibt');
  ok(D.draftConflicts(r, basis, frisch).length === 0, 'D3b verschiedene Felder sind kein Konflikt');
}
// D4 gleichzeitige Änderung desselben Feldes: Eingabe bleibt in der Maske, Konflikt wird gemeldet (Save fragt)
{
  const frisch = { ...kunde, phone: '+97339999999', revision: 4 };
  const r = lauf(kunde, [{ ...kunde, phone: '+97333111111' }, D.rebaseDraftUpdater(frisch, basis)]);
  const k = D.draftConflicts(r, basis, frisch);
  ok(r.phone === '+97333111111' && k.length === 1 && k[0].key === 'phone' && k[0].now === '+97339999999' && k[0].was === '+97333000000',
    'D4 dasselbe Feld woanders geändert: Eingabe bleibt, Konflikt mit altem/neuem Wert erkannt');
  ok(/phone: now "\+97339999999" — yours "\+97333111111"/.test(D.draftConflictQuestion(k)) && /overwrite the newer ones\?/.test(D.draftConflictQuestion(k)),
    'D4b die Rückfrage nennt Feld, neuen und eigenen Wert');
  const gleich = { ...kunde, phone: '+97333111111', revision: 4 };
  ok(D.draftConflicts({ ...kunde, phone: '+97333111111' }, basis, gleich).length === 0, 'D4c woanders auf denselben Wert geändert: kein Konflikt');
}
// D5 ohne Eingabe: alles frisch (keine veralteten Werte)
{
  const frisch = { ...kunde, firstName: 'Aly', email: 'neu@x.bh', revision: 5 };
  ok(JSON.stringify(lauf(kunde, [D.rebaseDraftUpdater(frisch, basis)])) === JSON.stringify(frisch), 'D5 ohne Eingabe übernimmt die Maske den aktuellen Datensatz vollständig');
}
// D6 bewusst geleertes Feld bleibt geleert; leer/null/undefined gelten als gleich
{
  const r = lauf(kunde, [{ ...kunde, phone: '' }, D.rebaseDraftUpdater({ ...kunde, revision: 4 }, basis)]);
  ok(r.phone === '' && r.revision === 4, 'D6 geleertes Feld bleibt leer');
  ok(Object.keys(D.draftEdits({ ...kunde, email: undefined, notes: null }, basis)).length === 0, 'D6b leer, null und undefined sind keine Eingabe');
}
// D7 Lieferant: Bildwunsch cprImage gehört zum Entwurf (null = entfernen bleibt erhalten)
{
  const lb = { id: 's1', name: 'Wingold', cprImage: undefined, phone: '1', updatedAt: 'T1' };
  const ST = ['cprImage'];
  const r = lauf(lb, [{ ...lb, cprImage: null }, D.rebaseDraftUpdater({ ...lb, phone: '2', updatedAt: 'T2' }, lb, ST)]);
  ok(r.cprImage === null && r.phone === '2', 'D7a Lieferant: der Wunsch „Dokument entfernen" (null) überlebt das Neuladen (strikt)');
  const ohne = lauf(lb, [{ ...lb, cprImage: null }, D.rebaseDraftUpdater({ ...lb, phone: '2' }, lb)]);
  ok(ohne.cprImage === undefined, 'D7a-Gegenprobe: ohne strikt wäre der Entfernen-Wunsch verloren');
  const neu = lauf(lb, [{ ...lb, cprImage: 'data:image/jpeg;base64,AAAA' }, D.rebaseDraftUpdater({ ...lb, phone: '2' }, lb, ST)]);
  ok(neu.cprImage === 'data:image/jpeg;base64,AAAA' && neu.phone === '2', 'D7b ein neu gewähltes Ausweisbild überlebt das Neuladen');
}

// D8 B1.3 Kommission: Eingaben bleiben, unberührte Felder folgen; gesperrtes Payout-Modell — dort gilt der Datensatz
{
  const k0: W = { agreedPrice: '5000', minimumPrice: '', commissionRate: '15', payoutModel: 'percent', excessSplitPct: '', expiryDate: '2027-01-01', notes: 'alt' };
  const r1 = lauf(k0, [{ ...k0, notes: 'meine Notiz' }, { ...k0, notes: 'meine Notiz', commissionRate: '20' }, D.rebaseDraftUpdater({ ...k0, agreedPrice: '5200' }, k0)]);
  ok(r1.notes === 'meine Notiz' && r1.commissionRate === '20' && r1.agreedPrice === '5200', 'D8a Kommission: zwei schnelle Eingaben bleiben, der neue Agreed Price kommt an');
  const PF = ['payoutModel', 'commissionRate', 'excessSplitPct'];
  const r2 = lauf(k0, [{ ...k0, payoutModel: 'cost_split', excessSplitPct: '40', notes: 'n' }, D.rebaseDraftUpdater({ ...k0 }, k0, [], PF)]);
  ok(r2.payoutModel === 'percent' && r2.excessSplitPct === '' && r2.notes === 'n', 'D8b gesperrtes Payout-Modell: der Datensatz gewinnt, die übrigen Eingaben bleiben');
  ok(D.draftConflicts({ ...k0, commissionRate: '30' }, k0, { ...k0, commissionRate: '25' }, [], PF).length === 0
    && D.draftConflicts({ ...k0, commissionRate: '30' }, k0, { ...k0, commissionRate: '25' }).length === 1,
    'D8c ein gesperrtes Feld wird nie per Rückfrage überschrieben (Gegenprobe ohne Sperre: Konflikt)');
}
// D9 B1.3 Rückfrage: Ja/Nein, und während der offenen Rückfrage erneut geändert → nicht schreiben
{
  const a: W = { name: 'A', email: 'x' };
  const k = D.draftConflicts({ ...a, name: 'mein' }, a, { ...a, name: 'fremd' });
  let gefragt = 0;
  ok(await D.confirmDraftSave(k, () => { gefragt++; return false; }, () => false) === 'declined' && gefragt === 1, 'D9a „Nein" → nicht speichern');
  ok(await D.confirmDraftSave(k, async () => true, () => false) === 'ok', 'D9b „Ja", Datensatz unverändert → speichern');
  let stand: W = { ...a, name: 'fremd' };
  const seen = stand;
  const res = await D.confirmDraftSave(k, async () => { stand = { ...stand, email: 'neu-waehrend-frage' }; return true; }, () => D.recordChangedSince(stand, seen));
  ok(res === 'stale', 'D9c „Ja", aber während der Rückfrage erneut geändert → nicht mit dem veralteten Klick-Stand schreiben');
  ok(await D.confirmDraftSave([], () => { throw new Error('darf nicht fragen'); }, () => false) === 'ok', 'D9d ohne Konflikt keine Rückfrage');
  ok(!D.recordChangedSince({ ...a }, a) && D.recordChangedSince({ ...a, email: 'y' }, a) && !D.recordChangedSince({ ...a, email: null }, { ...a, email: '' }),
    'D9e Neuladen ohne andere Werte zählt nicht als Änderung');
}

// V — Verdrahtung: kein Zurücksetzen bei jedem Neuladen mehr, Rückfrage vor dem Überschreiben, eine Seite je Datensatz.
const SEITEN: Array<[string, string, string, RegExp, string]> = [
  ['src/pages/customers/CustomerDetail.tsx', 'CustomerDetail', 'CustomerDetailPage', /useRecordDraft\(customer, editing, setForm, kundeAlsForm, \(\) => setIdPhoto\(undefined\)\)/, 'if (customer) { setForm({ ...customer }); setIdPhoto(undefined); }'],
  ['src/pages/suppliers/SupplierDetail.tsx', 'SupplierDetail', 'SupplierDetailPage', /useRecordDraft\(supplier, editing, setForm, lieferantAlsForm, undefined, LIEFERANT_STRIKT\)[\s\S]*const LIEFERANT_STRIKT = \['cprImage'\] as const;|const LIEFERANT_STRIKT = \['cprImage'\] as const;[\s\S]*useRecordDraft\(supplier, editing, setForm, lieferantAlsForm, undefined, LIEFERANT_STRIKT\)/, 'if (supplier) setForm({ ...supplier, cprImage: undefined });'],
  ['src/pages/orders/OrderDetail.tsx', 'OrderDetail', 'OrderDetailPage', /useRecordDraft\(order, editing, setForm, auftragAlsForm\)/, 'if (order) setForm({ ...order });'],
  ['src/pages/consignments/ConsignmentDetail.tsx', 'ConsignmentDetail', 'ConsignmentDetailPage',
    /const payoutGesperrt = consignment \? payoutModelLock\(consignment\)\.locked : false;\s*const entwurf = useRecordDraft\(consignment, editing, setForm, kommissionAlsForm, undefined, KEINE, payoutGesperrt \? PAYOUT_FELDER : KEINE\);/,
    '// Sync form when consignment loads'],
];
for (const [datei, exp, inner, hook, alt] of SEITEN) {
  const src = readFileSync(resolvePath(repo, datei), 'utf8').replace(/\r\n/g, '\n');
  ok(hook.test(src), `V1 ${exp}: Formular über useRecordDraft`);
  ok(!src.includes(alt), `V2 ${exp}: das alte Zurücksetzen bei jedem Neuladen ist weg`);
  ok(/if \(!\(await entwurf\.confirmSave\(form\)\)\) return;/.test(src) && !/draftConflictQuestion/.test(src),
    `V3 ${exp}: Save fragt vor dem Überschreiben und schreibt nach der Rückfrage keinen veralteten Stand`);
  ok(/entwurf\.notice/.test(src), `V3b ${exp}: der Hinweis „erneut geändert" ist sichtbar`);
  ok(new RegExp(`export function ${exp}\\(\\) \\{\\s*const \\{ id \\} = useParams<\\{ id: string \\}>\\(\\);\\s*return <${inner} key=\\{id \\?\\? ''\\} />;\\s*\\}`).test(src)
    && (src.match(new RegExp(`export function ${exp}\\b`, 'g')) ?? []).length === 1, `V4 ${exp}: eine frische Seite je Datensatz (key=id)`);
}
{
  const h = readFileSync(resolvePath(repo, 'src/core/forms/useRecordDraft.ts'), 'utf8');
  ok(/if \(!editing\) \{\s*basis\.current = null;\s*setForm\(fresh/.test(h), 'V5 außerhalb des Bearbeitens übernimmt die Maske den Datensatz wie bisher');
  ok(/const r = await confirmDraftSave\(conflicts\(form\), async \(q\) => await window\.confirm\(q\), \(\) => geaendertSeit\(seen\)\);\s*if \(r === 'stale'\) setNotice\(DRAFT_STALE_NOTICE\);\s*return r === 'ok';/.test(h)
    && /const seen = record;/.test(h) && /recordRef\.current = record;/.test(h), 'V7 confirmSave vergleicht den Klick-Stand mit dem zuletzt gezeigten Datensatz');
  ok(/if \(!basis\.current\) basis\.current = fresh;/.test(h) && /setForm\(\(f\) => rebaseDraftUpdater\(fresh, b, strictRef\.current, lockedRef\.current\)\(f/.test(h),'V6 beim Bearbeiten: Ausgangsstand einmal, dann Updater auf dem neuesten Stand');
}

console.log(`\n${fails.length === 0 ? 'PASS' : 'FAIL'} — B1.2/B1.3 Entwurf Kunde/Lieferant/Auftrag/Kommission: ${PASS} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
