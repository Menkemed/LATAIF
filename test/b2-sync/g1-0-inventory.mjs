// B2-G1.0 — Transaktionsinventar über den ECHTEN Aufrufgraphen (TypeScript-Compiler, tsconfig.app.json).
// Run: node test/b2-sync/g1-0-inventory.mjs [--json out.json]
//
// Was gezählt wird:
//  - Knoten: jede Funktion (Deklaration, Methode, Pfeil-/Funktionsausdruck) unter src/.
//  - Kanten: Aufrufe, aufgelöst über den Typprüfer — einschließlich Store-Aktionen (Schnittstelle → Implementierung
//    in `create(...)`), destrukturierter Store-Aktionen (`const { a } = useXStore()`), Selektoren
//    (`useXStore((s) => s.a)`), `get().a()` und `useXStore.getState().a()`. Ein Pfeil im Rumpf einer Funktion gilt als
//    von ihr ausgeführt (Callback).
//  - Schreiben: `.run(...)`/`.exec(...)` mit INSERT/UPDATE/DELETE/REPLACE; Changelog: track*-Funktionen und
//    `INSERT INTO sync_changelog`.
//  - Transaktionsgrenze: eine Funktion, die selbst `beginLedgerTransaction()` oder `run('BEGIN')` ruft (öffnet),
//    die Klammern `atomar(fn)`/`runOnPrimary(fn)` (ihr Pfeil-Argument läuft geschützt) und die Handler eines
//    `registerCommand(...)` (die Mutations-Maschine klammert jeden Fernauftrag: PC2, Handy, Primary-Hausbefehl).
//  - Ungeschützt erreichbar: es gibt einen Pfad von einer Wurzel (Funktion ohne Aufrufer: Maske, Ereignis,
//    Zeitgeber, Start) zum Knoten, der keine Transaktionsgrenze überquert.
// Grenzen: dynamische Aufrufe (Registries mit Funktionswerten, `ops[x]()`), Aufrufe über `any` und Aufrufe aus
// Rust werden nicht aufgelöst — die so entstehenden Wurzeln sind unten als „ohne Aufrufer“ ausgewiesen und manuell
// geprüft (Doku §11).
import ts from 'typescript';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cfgPath = resolve(repo, 'tsconfig.app.json');
const cfg = ts.parseJsonConfigFileContent(ts.readConfigFile(cfgPath, ts.sys.readFile).config, ts.sys, repo);
const program = ts.createProgram({ rootNames: cfg.fileNames, options: cfg.options });
const checker = program.getTypeChecker();
const rel = (f) => relative(repo, f).replace(/\\/g, '/');
const SEQ = ['document_sequences', 'sku_sequences', 'bulk_lot_sequences', 'ledger_sequence'];
const SYNC_TABLES = new Set(Object.keys(JSON.parse(readFileSync(resolve(repo, 'src/core/sync/sync-business-schema.json'), 'utf8')).tables));

const TRACK = new Map([
  ['trackChange', 0], ['trackInsert', 0], ['trackUpdate', 0], ['trackDelete', 0], ['trackStatusChange', 0],
  ['trackPayment', 0], ['trackRefund', 0], ['trackOfficeWrite', 0],
]);
const TRACK_FIXED = new Map([['trackLotRow', 'stock_lots'], ['trackProductRow', 'products']]);
const WRAPPERS = new Set(['atomar', 'runOnPrimary']);

const isFn = (n) => ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n);
const nodes = new Map();        // ts.Node → info
const storeImpl = new Map();    // `${file}#${name}` → ts.Node
const portImpl = new Map();     // Schnittstellen-Mitglied (Deklaration) → Implementierungen in Objektliteralen
const memberKey = (decl) => decl ? `${rel(decl.getSourceFile().fileName)}:${decl.pos}` : null;
let seq = 0;

function nameOf(n) {
  if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
  const p = n.parent;
  if (p && ts.isPropertyAssignment(p)) return p.name.getText();
  if (p && ts.isVariableDeclaration(p)) return p.name.getText();
  if (p && ts.isCallExpression(p)) {
    const c = p.expression.getText().split('.').pop();
    return `<cb ${c}>`;
  }
  return '<anon>';
}
const sqlText = (a) => {
  if (!a) return null;
  if (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) return a.text;
  if (ts.isTemplateExpression(a)) return a.head.text + a.templateSpans.map((s) => '${}' + s.literal.text).join('');
  return null;
};
const WRITE_RE = /^\s*(INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+([A-Za-z_][\w]*)/i;

// ── 1. Knoten anlegen ─────────────────────────────────────────────────────────────────────────────────────────────
for (const sf of program.getSourceFiles()) {
  if (sf.isDeclarationFile || !rel(sf.fileName).startsWith('src/')) continue;
  const file = rel(sf.fileName);
  const visit = (n, parentFn, inRegister) => {
    let here = parentFn, reg = inRegister;
    if (ts.isCallExpression(n) && n.expression.getText() === 'registerCommand') reg = true;
    if (isFn(n)) {
      const info = {
        id: ++seq, node: n, file, line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1, name: nameOf(n),
        parent: parentFn ? nodes.get(parentFn) : null, writes: [], tracks: [], trackUnknown: false, opensTx: false,
        callsParam: false, passesParamTo: [], out: [], in: [], registerRoot: reg && !inRegister ? true : (reg && parentFn && !nodes.get(parentFn).inRegister),
        inRegister: reg, storeAction: false,
      };
      nodes.set(n, info);
      if (n.parent && ts.isPropertyAssignment(n.parent) && ts.isObjectLiteralExpression(n.parent.parent)) {
        // Implementierung eines Schnittstellen-Mitglieds (Port-Objekt): über den Kontexttyp des Literals.
        try {
          const ct = checker.getContextualType(n.parent.parent);
          const prop = ct && checker.getPropertyOfType(ct, n.parent.name.getText());
          for (const d of prop?.declarations ?? []) if (ts.isPropertySignature(d) || ts.isMethodSignature(d)) {
            const k = memberKey(d); if (!portImpl.has(k)) portImpl.set(k, []); portImpl.get(k).push(n);
          }
        } catch { /* kein Kontexttyp */ }
      }
      if (file.startsWith('src/stores/') && n.parent && ts.isPropertyAssignment(n.parent)) {
        // Implementierung einer Store-Aktion: im Objekt, das `create(...)`'s Fabrik zurückgibt.
        let p = n.parent.parent; let inCreate = false;
        while (p) { if (ts.isCallExpression(p) && /(^|\.)create\b|persist|devtools/.test(p.expression.getText())) { inCreate = true; break; } p = p.parent; }
        if (inCreate) { info.storeAction = true; storeImpl.set(`${file}#${n.parent.name.getText()}`, n); }
      }
      here = n;
    }
    ts.forEachChild(n, (c) => visit(c, here, reg));
  };
  visit(sf, null, false);
}

// ── 2. Aufrufe auflösen ───────────────────────────────────────────────────────────────────────────────────────────
function storeFileOfCallee(expr) {
  // useXStore / useXStore.getState → die Datei, aus der useXStore stammt
  let id = expr;
  if (ts.isPropertyAccessExpression(id)) id = id.expression;
  if (ts.isCallExpression(id)) id = id.expression;
  if (ts.isPropertyAccessExpression(id)) id = id.expression;
  if (!ts.isIdentifier(id) || !/^use\w+Store$/.test(id.text)) return null;
  let s = checker.getSymbolAtLocation(id);
  if (s && s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s);
  const d = s?.declarations?.[0];
  return d ? rel(d.getSourceFile().fileName) : null;
}
function targetsOf(sym, site) {
  if (!sym) return [];
  if (sym.flags & ts.SymbolFlags.Alias) { try { sym = checker.getAliasedSymbol(sym); } catch { /* egal */ } }
  const out = [];
  for (const d of sym.declarations ?? []) {
    const f = rel(d.getSourceFile().fileName);
    if (isFn(d)) { out.push(d); continue; }
    if ((ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d)) && d.initializer && isFn(d.initializer)) { out.push(d.initializer); continue; }
    if ((ts.isPropertySignature(d) || ts.isMethodSignature(d)) && f.startsWith('src/stores/')) {
      const impl = storeImpl.get(`${f}#${d.name.getText()}`); if (impl) out.push(impl); continue;
    }
    if (ts.isPropertySignature(d) || ts.isMethodSignature(d)) { out.push(...(portImpl.get(memberKey(d)) ?? [])); continue; }
    if (ts.isBindingElement(d)) {
      const prop = (d.propertyName ?? d.name).getText();
      const vd = d.parent?.parent;
      if (vd && ts.isVariableDeclaration(vd) && vd.initializer) {
        const sfile = storeFileOfCallee(vd.initializer);
        const impl = sfile && storeImpl.get(`${sfile}#${prop}`); if (impl) out.push(impl);
      }
      continue;
    }
    if (ts.isVariableDeclaration(d) && d.initializer && ts.isCallExpression(d.initializer)) {
      // const a = useXStore((s) => s.a)
      const sel = d.initializer.arguments[0];
      const sfile = storeFileOfCallee(d.initializer.expression);
      if (sfile && sel && ts.isArrowFunction(sel) && ts.isPropertyAccessExpression(sel.body)) {
        const impl = storeImpl.get(`${sfile}#${sel.body.name.getText()}`); if (impl) out.push(impl);
      }
    }
  }
  void site;
  return out;
}
const argEdges = [];
const paramCalls = [];
const edge = (from, to, kind) => { if (!from || !to || from === to) return; from.out.push({ to, kind }); to.in.push({ from, kind }); };

for (const [n, info] of nodes) {
  const params = new Set((n.parameters ?? []).map((p) => p.name.getText()));
  const walk = (x) => {
    if (x !== n && isFn(x)) {
      // Eine Funktion im Rumpf wird nur dann von dieser ausgeführt, wenn sie als Argument übergeben wird (Callback,
      // IIFE). Als Eigenschaft/Variable/JSX-Attribut ist sie nur DEFINIERT — sie läuft, wenn jemand sie aufruft (sonst
      // ist sie eine Wurzel: Maske, Ereignis).
      const child = nodes.get(x);
      const p = x.parent;
      const alsArgument = p && (ts.isCallExpression(p) || ts.isNewExpression(p)) && (p.arguments ?? []).includes(x);
      const iife = p && ts.isParenthesizedExpression(p) && p.parent && ts.isCallExpression(p.parent) && p.parent.expression === p;
      if (alsArgument || iife) {
        const kind = alsArgument && WRAPPERS.has(p.expression.getText().split('.').pop()) ? 'tx' : 'inline';
        edge(info, child, kind);
        if (alsArgument && kind === 'inline') argEdges.push({ from: info, to: child, call: p });
      }
      return; // Rumpf gehört dem Kind
    }
    // Funktionsverweise (nicht Aufrufe) als Argument: an eine Klammer → geschützt; in registerCommand → Handler.
    if ((ts.isIdentifier(x) || ts.isPropertyAccessExpression(x)) && x.parent && !(ts.isCallExpression(x.parent) && x.parent.expression === x)
        && !ts.isPropertyAccessExpression(x.parent)) {
      const call = x.parent && (ts.isCallExpression(x.parent) && x.parent.arguments.includes(x)) ? x.parent : null;
      const inReg = info.inRegister;
      if (call || inReg) {
        const sym = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(x) ? x.name : x);
        for (const t of targetsOf(sym, x)) {
          const ti = nodes.get(t); if (!ti || ti === info) continue;
          if (inReg) { ti.registerRef = true; continue; }
          if (call && WRAPPERS.has(call.expression.getText().split('.').pop())) edge(info, ti, 'tx');
          else { edge(info, ti, 'ref'); if (call) argEdges.push({ from: info, to: ti, call }); }
        }
      }
    }
    if (ts.isCallExpression(x)) {
      const callee = x.expression;
      const nm = ts.isPropertyAccessExpression(callee) ? callee.name.text : (ts.isIdentifier(callee) ? callee.text : '');
      if (nm === 'beginLedgerTransaction') info.opensTx = true;
      if ((nm === 'run' || nm === 'exec') && x.arguments.length > 0) {
        const t = sqlText(x.arguments[0]);
        if (t && /^\s*BEGIN\b/i.test(t)) info.opensTx = true;
        const m = t && WRITE_RE.exec(t);
        if (m) {
          const table = m[2];
          if (table === 'sync_changelog' && /^\s*INSERT/i.test(t)) info.tracks.push('*direct');
          else info.writes.push(table);
        }
      }
      if (TRACK.has(nm)) {
        const a = x.arguments[0];
        if (a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))) info.tracks.push(a.text); else info.trackUnknown = true;
      }
      if (TRACK_FIXED.has(nm)) info.tracks.push(TRACK_FIXED.get(nm));
      if (ts.isIdentifier(callee) && params.has(callee.text)) info.callsParam = true;
      // Aufruf eines Parameters einer UMSCHLIESSENDEN Funktion (amPrimary: runExclusive(async () => { BEGIN; work(); }))
      if (ts.isIdentifier(callee) && !params.has(callee.text)) {
        const ps = checker.getSymbolAtLocation(callee);
        const pd = ps?.declarations?.[0];
        if (pd && ts.isParameter(pd) && isFn(pd.parent) && pd.parent !== n) paramCalls.push({ owner: pd.parent, caller: n });
      }
      for (const a of x.arguments) if (ts.isIdentifier(a) && params.has(a.text)) info.passesParamTo.push(x);
      const sym = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(callee) ? callee.name : callee);
      for (const t of targetsOf(sym, x)) { const ti = nodes.get(t); if (ti) edge(info, ti, 'call'); }
    }
    ts.forEachChild(x, walk);
  };
  // Ein Pfeil mit Ausdruck-Rumpf (`() => f(x)`): der Ausdruck selbst ist der Aufruf.
  if (n.body) { if (ts.isBlock(n.body)) ts.forEachChild(n.body, walk); else walk(n.body); }
}

// ── 2b. Klammern: öffnet selbst eine Transaktion und ruft ihr Funktionsargument — oder reicht es an eine Klammer ──
const calleeNodes = (call) => {
  const c = call.expression;
  const sym = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(c) ? c.name : c);
  return targetsOf(sym, call).map((t) => nodes.get(t)).filter(Boolean);
};
const wrapper = new Set([...nodes.values()].filter((i) => i.opensTx && i.callsParam));
for (const { owner, caller } of paramCalls) {
  // eine Funktion auf der lexikalischen Kette vom Aufrufer bis zum Eigentümer öffnet die Transaktion
  let x = nodes.get(caller); const o = nodes.get(owner);
  while (x && x !== o) { if (x.opensTx) { wrapper.add(o); break; } x = x.parent; }
  if (x === o && o.opensTx) wrapper.add(o);
}
for (const i of nodes.values()) if (WRAPPERS.has(i.name) && !i.node.parent?.kind) wrapper.add(i);
for (let changed = true; changed;) {
  changed = false;
  for (const i of nodes.values()) {
    if (wrapper.has(i)) continue;
    if (i.passesParamTo.some((call) => WRAPPERS.has(call.expression.getText().split('.').pop()) || calleeNodes(call).some((t) => wrapper.has(t)))) { wrapper.add(i); changed = true; }
  }
}
for (const e of argEdges) {
  if (!calleeNodes(e.call).some((t) => wrapper.has(t))) continue;
  for (const o of e.from.out) if (o.to === e.to) o.kind = 'tx';
  for (const o of e.to.in) if (o.from === e.from) o.kind = 'tx';
}
export const KLAMMERN = [...wrapper].map((i) => `${i.file.replace(/^src\//, '')}:${i.name}`).sort();

// ── 3. Transitive Wirkung ─────────────────────────────────────────────────────────────────────────────────────────
function closure(info, memo = new Map()) {
  if (memo.has(info)) return memo.get(info);
  const r = { writes: new Map(), tracks: new Set(), trackUnknown: false, stmts: 0 };
  memo.set(info, r);
  for (const w of info.writes) r.writes.set(w, (r.writes.get(w) ?? 0) + 1);
  r.stmts += info.writes.filter((w) => SYNC_TABLES.has(w) || SEQ.includes(w)).length;
  for (const t of info.tracks) r.tracks.add(t);
  r.trackUnknown ||= info.trackUnknown;
  for (const e of info.out) {
    const c = closure(e.to, memo);
    for (const [w, k] of c.writes) r.writes.set(w, (r.writes.get(w) ?? 0) + k);
    r.stmts += c.stmts;
    for (const t of c.tracks) r.tracks.add(t);
    r.trackUnknown ||= c.trackUnknown;
  }
  return r;
}
const memo = new Map();
for (const info of nodes.values()) closure(info, memo);
// Schreibvorgänge, die OHNE eigene Transaktion laufen: nicht in Teilbäume, die selbst eine öffnen oder über eine
// Klammer laufen (dort ist der Teil für sich atomar).
const offenMemo = new Map();
function offen(info, stack = new Set()) {
  if (offenMemo.has(info)) return offenMemo.get(info);
  if (stack.has(info)) return { n: 0, tabellen: [] };
  stack.add(info);
  let n = info.writes.filter((w) => SYNC_TABLES.has(w) || SEQ.includes(w)).length;
  const tabellen = new Set(info.writes.filter((w) => SYNC_TABLES.has(w) || SEQ.includes(w)));
  for (const e of info.out) {
    if (e.kind === 'tx' || e.to.opensTx || e.to.inRegister || e.to.registerRef) continue;
    const c = offen(e.to, stack); n += c.n; for (const t of c.tabellen) tabellen.add(t);
  }
  stack.delete(info);
  const r = { n, tabellen: [...tabellen].sort() };
  offenMemo.set(info, r);
  return r;
}

// ── 4. Ungeschützte Erreichbarkeit ────────────────────────────────────────────────────────────────────────────────
// Eine Kante überquert eine Grenze, wenn sie in ein Klammer-Argument führt (`tx`) oder aus einer Funktion kommt,
// die selbst eine Transaktion öffnet. Ein registerCommand-Handler ist eine geschützte Wurzel.
const isRoot = (i) => i.in.length === 0;
const unprotected = new Set();
const viaRoot = new Map();
const pred = new Map();
const queue = [];
const DEV = (i) => /^src\/pages\/admin\/RepairFlowTestPage/.test(i.file);
// Wurzeln: Masken (tsx), Ereignisse, Start; eine Store-Aktion ohne Aufrufer ist toter Code, keine Wurzel.
const wurzelArt = (i) => (i.storeAction ? 'tot' : (/\.tsx$/.test(i.file) ? 'maske' : 'dynamisch'));
for (const i of nodes.values()) if (isRoot(i) && !i.inRegister && !i.registerRef && !DEV(i) && wurzelArt(i) !== 'tot') { unprotected.add(i); viaRoot.set(i, i); queue.push(i); }
while (queue.length) {
  const i = queue.shift();
  if (i.opensTx) continue;                  // alles darunter läuft in seiner Transaktion
  for (const e of i.out) {
    if (e.kind === 'tx' || e.to.inRegister || e.to.registerRef) continue;
    if (!unprotected.has(e.to)) { unprotected.add(e.to); viaRoot.set(e.to, viaRoot.get(i)); pred.set(e.to, i); queue.push(e.to); }
  }
}
const reachable = new Set();
{
  const q = [...nodes.values()].filter((i) => isRoot(i));
  for (const i of q) reachable.add(i);
  while (q.length) { const i = q.shift(); for (const e of i.out) if (!reachable.has(e.to)) { reachable.add(e.to); q.push(e.to); } }
}

// ── 5. Einordnung ─────────────────────────────────────────────────────────────────────────────────────────────────
const callersOf = (i) => [...new Set(i.in.map((e) => {
  let f = e.from; while (f.parent && /^<(cb|anon)/.test(f.name)) f = f.parent;
  return `${f.file.replace(/^src\//, '')}:${f.name}`;
}))];
function klasse(i) {
  const c = memo.get(i);
  const business = [...c.writes.keys()].filter((t) => SYNC_TABLES.has(t));
  const ungetrackt = business.filter((t) => !c.tracks.has(t) && !c.tracks.has('*direct'));
  const changelogLuecke = ungetrackt.length > 0 && !c.trackUnknown;
  const inner = i.opensTx || i.in.some((e) => e.kind === 'tx');
  if (i.in.length === 0 && !i.inRegister && !i.registerRef) return { k: 'D', why: 'kein Aufrufer im Quelltext', business, ungetrackt };
  if (changelogLuecke) return { k: 'E', why: `ungetrackt: ${ungetrackt.join(', ')}`, business, ungetrackt };
  if (inner || !unprotected.has(i)) return { k: 'A', why: inner ? 'eigene Klammer' : 'nur aus Transaktionen erreichbar', business, ungetrackt };
  const o = offen(i);
  if (o.n === 0) return { k: 'A', why: 'alle Schreibvorgänge in eigenen Teil-Transaktionen', business, ungetrackt };
  if (o.n <= 1) return { k: 'B', why: 'ein Schreibvorgang (+ Changelog)', business, ungetrackt };
  return { k: 'C', why: `${o.n} Schreibvorgänge (${o.tabellen.join(', ')}) ohne Klammer erreichbar (über ${viaRoot.get(i).file.replace(/^src\//, '')}:${viaRoot.get(i).name})`, business, ungetrackt };
}

const zeilen = [];
for (const i of nodes.values()) {
  if (!i.storeAction) continue;
  const c = memo.get(i);
  if (c.stmts === 0 && c.tracks.size === 0) continue;          // liest nur
  const k = klasse(i);
  zeilen.push({
    gruppe: 'store', aktion: `${i.file.replace(/^src\/stores\//, '').replace(/\.ts$/, '')}.${i.name}`, ort: `${i.file}:${i.line}`,
    aufrufer: callersOf(i), tabellen: [...c.writes.keys()].sort(), stmts: c.stmts, changelog: [...c.tracks].sort(), trackUnknown: c.trackUnknown,
    grenze: i.opensTx ? 'eigene Transaktion' : (i.in.some((e) => e.kind === 'tx') ? 'Klammer (atomar/runOnPrimary)' : (unprotected.has(i) ? 'keine auf mindestens einem Pfad' : 'Aufrufer-Transaktion')),
    klasse: k.k, befund: k.why,
  });
}
// Weitere Schreibwege außerhalb der Stores: ungeschützt erreichbare Funktionen, die selbst schreiben.
const weitere = [];
for (const i of nodes.values()) {
  if (i.storeAction || i.file.startsWith('src/stores/')) continue;
  if (i.writes.length === 0 && i.tracks.length === 0) continue;
  if (!unprotected.has(i)) continue;
  if (i.opensTx) continue;
  const c = memo.get(i);
  const business = [...c.writes.keys()].filter((t) => SYNC_TABLES.has(t));
  if (business.length === 0) continue;
  const ungetrackt = business.filter((t) => !c.tracks.has(t) && !c.tracks.has('*direct'));
  weitere.push({ gruppe: 'core', aktion: `${i.file.replace(/^src\//, '')}:${i.name}`, ort: `${i.file}:${i.line}`, aufrufer: callersOf(i),
    tabellen: [...c.writes.keys()].sort(), stmts: c.stmts, changelog: [...c.tracks].sort(), trackUnknown: c.trackUnknown,
    ungetrackt, wurzel: `${viaRoot.get(i).file.replace(/^src\//, '')}:${viaRoot.get(i).name}` });
}

export const kette = (i) => { const k = []; for (let x = i; x; x = pred.get(x)) k.push(`${x.file.replace(/^src\//, '')}:${x.line}:${x.name}`); return k.reverse(); };
for (const z of zeilen) { const i = [...nodes.values()].find((n) => `${n.file}:${n.line}` === z.ort); if (i && unprotected.has(i)) z.pfad = kette(i); }
for (const z of weitere) { const i = [...nodes.values()].find((n) => `${n.file}:${n.line}` === z.ort); if (i) z.pfad = kette(i); }
// E — Changelog-Lücke, lokal geprüft: eine Funktion schreibt eine Sync-Tabelle direkt, und weder sie noch ihre
// direkten Aufrufer/Aufgerufenen (eine Ebene) melden diese Tabelle (Literal) und keiner meldet eine variable Tabelle.
const nah = (i) => [i, ...i.out.map((e) => e.to), ...i.in.map((e) => e.from)];
const luecken = [];
for (const i of nodes.values()) {
  const direkt = [...new Set(i.writes.filter((w) => SYNC_TABLES.has(w)))];
  if (!direkt.length || !reachable.has(i)) continue;
  const umfeld = nah(i);
  if (umfeld.some((x) => x.trackUnknown)) continue;
  const gemeldet = new Set(umfeld.flatMap((x) => x.tracks));
  if (gemeldet.has('*direct')) continue;
  const offenT = direkt.filter((t) => !gemeldet.has(t));
  if (offenT.length) luecken.push({ ort: `${i.file}:${i.line}`, funktion: i.name, tabellen: offenT, geschuetzt: !unprotected.has(i), aufrufer: callersOf(i).slice(0, 4) });
}
for (const z of zeilen) {
  const i = [...nodes.values()].find((n) => `${n.file}:${n.line}` === z.ort);
  const l = luecken.filter((x) => { const n = [...nodes.values()].find((m) => `${m.file}:${m.line}` === x.ort); return n && (n === i || memo.get(i) && i.out.some((e) => e.to === n)); });
  if (l.length && z.klasse !== 'D') { z.klasseVorE = z.klasse; z.klasse = 'E'; z.befund = `ungetrackt: ${[...new Set(l.flatMap((x) => x.tabellen))].join(', ')}; ${z.befund}`; }
}
const zaehl = (k) => zeilen.filter((z) => z.klasse === k).length;
const out = { luecken: luecken.sort((a, b) => a.ort.localeCompare(b.ort)), store: zeilen.sort((a, b) => a.aktion.localeCompare(b.aktion)), core: weitere.sort((a, b) => a.aktion.localeCompare(b.aktion)),
  summe: { store: zeilen.length, A: zaehl('A'), B: zaehl('B'), C: zaehl('C'), D: zaehl('D'), E: zaehl('E'), coreUngeschuetzt: weitere.length,
    knoten: nodes.size, kanten: [...nodes.values()].reduce((s, i) => s + i.out.length, 0) } };
const ji = process.argv.indexOf('--json');
if (ji > 0) writeFileSync(process.argv[ji + 1], JSON.stringify(out, null, 1));
const mi = process.argv.indexOf('--md');
if (mi > 0) {
  const esc = (x) => String(x ?? '').replace(/\|/g, '/');
  const L = ['# B2-G1.0 — Transaktionsinventar (generiert)', '',
    'Erzeugt von `node test/b2-sync/g1-0-inventory.mjs --md <datei>` (TypeScript-Compiler-API über tsconfig.app.json).',
    'Klassen: A Elterntransaktion/eigene Klammer · B ein Schreibvorgang inkl. Changelog · C mehrere Schreibvorgänge ohne Klammer erreichbar · D ohne Aufrufer · E Changelog fehlt/unvollständig.',
    'Die manuelle Prüfung (Kanon §11) korrigiert einzelne Zeilen; maßgeblich ist §11.', '',
    `Summe: ${JSON.stringify(out.summe)}`, '',
    '## Store-Aktionen', '', '| Aktion | Klasse | Aufrufer | Tabellen (Sync/Seq) | Grenze | Changelog | Befund |', '|---|---|---|---|---|---|---|'];
  for (const z of out.store) L.push(`| ${esc(z.aktion)} | ${z.klasse} | ${esc((z.aufrufer || []).slice(0, 3).join('; '))} | ${esc(z.tabellen.filter((t) => SYNC_TABLES.has(t) || SEQ.includes(t)).join(', '))} | ${esc(z.grenze)} | ${esc(z.changelog.join(', '))} | ${esc(z.befund)} |`);
  L.push('', '## Schreibende Nicht-Store-Funktionen ohne Klammer erreichbar', '', '| Funktion | Ort | Tabellen | Changelog | Wurzel |', '|---|---|---|---|---|');
  for (const z of out.core) L.push(`| ${esc(z.aktion)} | ${esc(z.ort)} | ${esc(z.tabellen.filter((t) => SYNC_TABLES.has(t) || SEQ.includes(t)).join(', '))} | ${esc(z.changelog.join(', '))} | ${esc(z.wurzel)} |`);
  L.push('', '## Changelog-Lücken (lokal, eine Ebene)', '', '| Ort | Funktion | ungetrackt | geschützt | Aufrufer |', '|---|---|---|---|---|');
  for (const z of out.luecken) L.push(`| ${esc(z.ort)} | ${esc(z.funktion)} | ${esc(z.tabellen.join(', '))} | ${z.geschuetzt ? 'ja' : 'nein'} | ${esc(z.aufrufer.join('; '))} |`);
  writeFileSync(process.argv[mi + 1], L.join('\n') + '\n');
}
console.log(JSON.stringify(out.summe));
