// ════════════════════════════════════════════════════════════════════════════
// v0.8.121 — „Agent Settlement Statement": ein eigener, druckbarer Auszug je Agent. Getrennt:
//   • was der Agent uns aus „Agent collected"-Verkäufen schuldet (offene Abrechnungen ohne Rechnung);
//   • was wir dem Agenten aus „I collected from customer"-Verkäufen schulden (Agentenanteil), samt Zahlungen,
//     Verrechnungen und Rückforderungen.
// Rein aus den geladenen Listen (Primary == PC2) — nichts wird gebucht. Gedruckt wie überall über einen versteckten iframe.
// ════════════════════════════════════════════════════════════════════════════
import type { Agent, AgentTransfer } from '@/core/models/types';
import type { AgentShareMovement } from '@/core/agents/agent-share';

const esc = (v: unknown): string => String(v ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[c]);
const bhd = (n: number): string => (Math.round((Number(n) || 0) * 1000) / 1000).toFixed(3);

export interface AgentStatementInput {
  agent: Agent;
  transfers: AgentTransfer[];
  movements: AgentShareMovement[];
  /** Anzeigename eines Artikels (SKU/Name). */
  itemLabel: (t: AgentTransfer) => string;
  /** Rechnungsnummer zu einer Rechnungskennung. */
  invoiceLabel: (invoiceId: string) => string;
  branchName?: string;
  printedAt?: Date;
}

export interface AgentStatementFigures {
  receivable: number;
  payable: number;
  reclaim: number;
  receivableRows: Array<{ t: AgentTransfer; open: number }>;
  shareRows: Array<{ t: AgentTransfer; share: number; paid: number; offset: number; repaid: number; outstanding: number }>;
}

/** Die Zahlen des Auszugs — rein (auch für Tests). */
export function agentStatementFigures(transfers: readonly AgentTransfer[]): AgentStatementFigures {
  const receivableRows = transfers
    .filter((t) => t.status === 'sold' && !t.invoiceId && t.collectionMode !== 'CUSTOMER')
    .map((t) => ({ t, open: Math.max(0, (t.settlementAmount || 0) - (t.settlementPaidAmount || 0)) }))
    .filter((r) => r.open > 0.0005);
  const shareRows = transfers
    .filter((t) => t.agentShare && (t.collectionMode === 'CUSTOMER' || t.agentShare.share !== 0 || t.agentShare.hasSettlement))
    .map((t) => ({ t, ...t.agentShare! }));
  const receivable = receivableRows.reduce((s, r) => s + r.open, 0);
  let payable = 0, reclaim = 0;
  for (const r of shareRows) { if (r.outstanding > 0) payable += r.outstanding; else reclaim += -r.outstanding; }
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  return { receivable: r3(receivable), payable: r3(payable), reclaim: r3(reclaim), receivableRows, shareRows };
}

const KIND: Record<string, string> = { SHARE: 'Agent share', PAYMENT: 'Paid to agent', REPAYMENT: 'Repaid by agent', OFFSET: 'Offset' };

export function agentStatementHtml(inp: AgentStatementInput): string {
  const f = agentStatementFigures(inp.transfers);
  const at = inp.printedAt ?? new Date();
  const th = 'text-align:left;border-bottom:1px solid #999;padding:4px 6px;font-size:10px;text-transform:uppercase;color:#555';
  const td = 'padding:4px 6px;border-bottom:1px solid #eee;font-size:11px';
  const num = `${td};text-align:right;font-family:monospace`;
  const recRows = f.receivableRows.map((r) => `<tr><td style="${td}">${esc(r.t.transferNumber)}</td><td style="${td}">${esc(inp.itemLabel(r.t))}</td>`
    + `<td style="${td}">${esc((r.t.soldAt || '').slice(0, 10))}</td><td style="${num}">${bhd(r.t.settlementAmount || 0)}</td>`
    + `<td style="${num}">${bhd(r.t.settlementPaidAmount || 0)}</td><td style="${num}">${bhd(r.open)}</td></tr>`).join('');
  const shareRows = f.shareRows.map((r) => `<tr><td style="${td}">${esc(r.t.transferNumber)}</td><td style="${td}">${esc(inp.itemLabel(r.t))}</td>`
    + `<td style="${td}">${r.t.invoiceId ? esc(inp.invoiceLabel(r.t.invoiceId)) : '—'}</td><td style="${num}">${bhd(r.share)}</td>`
    + `<td style="${num}">${bhd(r.paid)}</td><td style="${num}">${bhd(r.offset)}</td><td style="${num}">${bhd(r.repaid)}</td>`
    + `<td style="${num}">${r.outstanding < 0 ? '(' + bhd(-r.outstanding) + ')' : bhd(r.outstanding)}</td></tr>`).join('');
  const byNo = new Map(inp.transfers.map((t) => [t.id, t.transferNumber]));
  const movRows = [...inp.movements].sort((a, b) => (a.occurredAt < b.occurredAt ? -1 : a.occurredAt > b.occurredAt ? 1 : 0))
    .map((m) => `<tr style="${m.reversedAt ? 'color:#999;text-decoration:line-through' : ''}"><td style="${td}">${esc(m.occurredAt.slice(0, 10))}</td>`
      + `<td style="${td}">${esc(byNo.get(m.transferId) ?? '')}</td><td style="${td}">${esc(KIND[m.kind] ?? m.kind)}${m.targetTransferId ? ' → ' + esc(byNo.get(m.targetTransferId) ?? '') : ''}`
      + `${m.reversedAt ? ' (reversed)' : ''}</td><td style="${td}">${esc(m.method && m.kind !== 'OFFSET' ? m.method : '')}</td>`
      + `<td style="${num}">${bhd(m.amount)}</td></tr>`).join('');
  const empty = (cols: number) => `<tr><td colspan="${cols}" style="${td};color:#888">—</td></tr>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Agent Settlement Statement</title>
<style>@page{size:A4;margin:14mm}body{font-family:Arial,Helvetica,sans-serif;color:#111}h1{font-size:18px;margin:0 0 4px}
h2{font-size:13px;margin:18px 0 6px}table{width:100%;border-collapse:collapse}.k{display:flex;gap:12px;margin-top:10px}
.k div{flex:1;border:1px solid #ccc;border-radius:6px;padding:8px}.k b{display:block;font-size:15px;font-family:monospace}</style></head><body>
<h1>Agent Settlement Statement</h1>
<div style="font-size:12px">${esc(inp.agent.name)}${inp.agent.company ? ' · ' + esc(inp.agent.company) : ''}${inp.agent.phone ? ' · ' + esc(inp.agent.phone) : ''}</div>
<div style="font-size:11px;color:#555">${inp.branchName ? esc(inp.branchName) + ' · ' : ''}Printed ${esc(at.toISOString().slice(0, 10))}</div>
<div class="k">
  <div>Agent owes us (agent collected)<b>${bhd(f.receivable)} BHD</b></div>
  <div>We owe the agent (agent share)<b>${bhd(f.payable)} BHD</b></div>
  <div>Agent owes back (reclaim)<b>${bhd(f.reclaim)} BHD</b></div>
</div>
<h2>Agent collected — open settlements</h2>
<table><thead><tr><th style="${th}">Transfer</th><th style="${th}">Item</th><th style="${th}">Sold</th><th style="${th};text-align:right">Settlement</th>
<th style="${th};text-align:right">Paid</th><th style="${th};text-align:right">Open</th></tr></thead><tbody>${recRows || empty(6)}</tbody></table>
<h2>I collected from customer — agent share</h2>
<table><thead><tr><th style="${th}">Transfer</th><th style="${th}">Item</th><th style="${th}">Invoice</th><th style="${th};text-align:right">Share</th>
<th style="${th};text-align:right">Paid</th><th style="${th};text-align:right">Offset</th><th style="${th};text-align:right">Repaid</th>
<th style="${th};text-align:right">Outstanding</th></tr></thead><tbody>${shareRows || empty(8)}</tbody></table>
<h2>Agent share movements</h2>
<table><thead><tr><th style="${th}">Date</th><th style="${th}">Transfer</th><th style="${th}">Entry</th><th style="${th}">Method</th>
<th style="${th};text-align:right">Amount</th></tr></thead><tbody>${movRows || empty(5)}</tbody></table>
<div style="font-size:10px;color:#777;margin-top:14px">Offsets are made manually only. Amounts in brackets are owed back by the agent.</div>
</body></html>`;
}

export function printAgentStatement(inp: AgentStatementInput): void {
  const html = agentStatementHtml(inp);
  const old = document.getElementById('lataif-agent-statement');
  if (old) old.remove();
  const iframe = document.createElement('iframe');
  iframe.id = 'lataif-agent-statement';
  iframe.style.cssText = 'position:fixed;top:-10000px;left:-10000px;width:0;height:0;border:none;';
  document.body.appendChild(iframe);
  const doc = iframe.contentDocument || iframe.contentWindow?.document;
  if (!doc) { iframe.remove(); throw new Error('print frame unavailable'); }
  doc.open(); doc.write(html); doc.close();
  setTimeout(() => {
    try { iframe.contentWindow?.focus(); iframe.contentWindow?.print(); } catch (e) { console.error('[agent-statement] print failed', e); }
    setTimeout(() => iframe.remove(), 2000);
  }, 300);
}
