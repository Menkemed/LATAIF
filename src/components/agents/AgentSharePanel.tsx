// v0.8.121 — „I collected from customer": der Agentenanteil eines Transfers (Detailseite), Primary == PC2.
//   • vor der Rechnung: die beiden Abzüge als Vorwahl für „Create Invoice";
//   • nach einer „I collected"-Rechnung: Anteil, bezahlt, verrechnet, Rückforderung, offen — Pay agent share (voll/teilweise,
//     Tag, Zahlungsweg), Rückzahlung einer Überzahlung, manuelle Verrechnung mit einer offenen „Agent collected"-Forderung
//     desselben Agenten, Storno (mit Grund). Gebucht wird am Primary (`agent-share-house.ts`).
//   • Rückforderung (der Agent schuldet zurück): Rückzahlung (Cash/Bank/Benefit, auch teilweise) ODER manuelle Verrechnung
//     mit dem offenen Agentenanteil eines anderen „I collected"-Transfers desselben Agenten.
import { useMemo, useState } from 'react';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Bhd } from '@/components/ui/Bhd';
import { WriteError } from '@/components/shared/WriteError';
import { useAgentStore } from '@/stores/agentStore';
import { useSharedWrites, nichtAmClient, fehlertext } from '@/core/data/shared-write';
import { todayIso } from '@/core/utils/business-date';
import type { AgentTransfer } from '@/core/models/types';
import {
  agentShareActionBody, agentShareActionOnPrimary, setTransferCollectionOnPrimary, transferCollectionBody, type AgentShareAction,
} from '@/core/agents/agent-share-house';
import { AgentDeductCheckboxes, deductFlagsOf, type DeductFlags } from '@/components/agents/AgentCollectionFields';
import { ChangePaymentMethod } from '@/components/payments/ChangePaymentMethod';

const KIND_LABEL: Record<string, string> = {
  SHARE: 'Agent share', PAYMENT: 'Paid to agent', REPAYMENT: 'Repaid by agent', OFFSET: 'Offset against agent receivable',
};

interface Basis { excess?: number; vatDeducted?: number; cardFeesDeducted?: number; base?: number; agentPct?: number; invoiceGross?: number; ourPrice?: number }

export function AgentSharePanel({ transfer }: { transfer: AgentTransfer }) {
  const { transfers, shareMovements, loadTransfers } = useAgentStore();
  const w = useSharedWrites();
  const [flags, setFlags] = useState<DeductFlags>(deductFlagsOf(transfer));
  const [form, setForm] = useState<null | 'pay' | 'repay' | 'offset' | 'offset_reclaim'>(null);
  const [amount, setAmount] = useState(0);
  const [date, setDate] = useState(todayIso());
  const [method, setMethod] = useState<'cash' | 'bank' | 'benefit'>('cash');
  const [target, setTarget] = useState('');
  const [note, setNote] = useState('');
  const [reversing, setReversing] = useState<string | null>(null);
  const [reason, setReason] = useState('');

  const mine = useMemo(() => shareMovements.filter((m) => m.transferId === transfer.id)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)), [shareMovements, transfer.id]);
  const offsetTargets = useMemo(() => transfers.filter((t) => t.agentId === transfer.agentId && t.id !== transfer.id
    && t.status === 'sold' && !t.invoiceId && t.collectionMode !== 'CUSTOMER'
    && (t.settlementAmount || 0) - (t.settlementPaidAmount || 0) > 0.0005), [transfers, transfer.agentId, transfer.id]);
  // Für eine Rückforderung: offene Agentenanteile anderer „I collected"-Transfers desselben Agenten.
  const reclaimTargets = useMemo(() => transfers.filter((t) => t.agentId === transfer.agentId && t.id !== transfer.id
    && t.collectionMode === 'CUSTOMER' && !!t.invoiceId && (t.agentShare?.outstanding ?? 0) > 0.0005), [transfers, transfer.agentId, transfer.id]);

  if (transfer.status === 'cancelled' || transfer.status === 'returned') return null;
  const iCollected = transfer.collectionMode === 'CUSTOMER' && !!transfer.invoiceId;
  if (transfer.invoiceId && !iCollected) return null; // „Agent collected" umgewandelt — wie bisher, ohne Abzüge.

  const st = transfer.agentShare ?? { share: 0, paid: 0, offset: 0, repaid: 0, outstanding: 0, hasSettlement: false };
  const planChanged = !transfer.invoiceId && (flags.plan ?? null) !== (transfer.collectionPlan ?? null);
  const flagsChanged = flags.deductVat !== (transfer.deductVat === true) || flags.deductCardFees !== (transfer.deductCardFees === true) || planChanged;
  const lastBasis: Basis | null = (() => {
    const s = [...mine].reverse().find((m) => m.kind === 'SHARE' && m.basis);
    try { return s?.basis ? JSON.parse(s.basis) as Basis : null; } catch { return null; }
  })();

  function fassung(was: string): number | null {
    if (w.remote && !transfer.revision) { alert(fehlertext(nichtAmClient(was + ' (no revision loaded)'))); return null; }
    return transfer.revision ?? 0;
  }

  async function saveFlags() {
    const rev = fassung('changing the agent share deductions');
    if (rev === null) return;
    if (!await w.ok('transfers.set_collection', {
      local: () => setTransferCollectionOnPrimary(transfer.id, flags, rev || undefined),
      remote: () => transferCollectionBody({ id: transfer.id, revision: rev }, flags),
    })) return;
    loadTransfers();
  }

  async function run(a: AgentShareAction) {
    if (!await w.ok('agents.share_movement', {
      local: () => agentShareActionOnPrimary(a),
      remote: () => agentShareActionBody(a),
    })) return;
    setForm(null); setNote('');
    loadTransfers();
  }

  async function submit() {
    if (form === 'pay' || form === 'repay') await run({ action: form, transferId: transfer.id, amount, method, date, note: note || null });
    else if (form === 'offset') await run({ action: 'offset', transferId: transfer.id, targetTransferId: target, amount, date, note: note || null });
    else if (form === 'offset_reclaim') await run({ action: 'offset_reclaim', transferId: transfer.id, targetTransferId: target, amount, date, note: note || null });
  }

  async function reverse(movementId: string) {
    if (!reason.trim()) return;
    await run({ action: 'reverse', movementId, reason: reason.trim() });
    setReversing(null); setReason('');
  }

  function open(kind: 'pay' | 'repay' | 'offset' | 'offset_reclaim') {
    w.clear();
    setForm(kind);
    setDate(todayIso());
    setNote('');
    if (kind === 'offset') {
      const t0 = offsetTargets[0];
      setTarget(t0?.id ?? '');
      const open0 = t0 ? (t0.settlementAmount || 0) - (t0.settlementPaidAmount || 0) : 0;
      setAmount(Math.round(Math.min(st.outstanding, open0) * 1000) / 1000);
    } else if (kind === 'offset_reclaim') {
      const t0 = reclaimTargets[0];
      setTarget(t0?.id ?? '');
      setAmount(Math.round(Math.min(-st.outstanding, t0?.agentShare?.outstanding ?? 0) * 1000) / 1000);
    } else {
      setAmount(Math.round(Math.abs(st.outstanding) * 1000) / 1000);
    }
  }

  const row = (label: string, v: number, strong?: boolean, color?: string) => (
    <div className="flex justify-between" style={{ fontSize: 12, marginBottom: 3 }}>
      <span style={{ color: '#6B7280' }}>{label}</span>
      <span className="font-mono" style={{ color: color ?? '#0F0F10', fontWeight: strong ? 600 : 400 }}><Bhd v={v}/> BHD</span>
    </div>
  );

  return (
    <Card style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }} data-agent-share-panel>
      <div className="flex justify-between items-center">
        <span className="text-overline">{iCollected ? 'AGENT SHARE — I COLLECTED FROM CUSTOMER' : 'AGENT SHARE DEDUCTIONS (FOR "I COLLECTED FROM CUSTOMER")'}</span>
      </div>

      <div className="flex items-end gap-3">
        <AgentDeductCheckboxes compact withPlan={!transfer.invoiceId} value={flags} onChange={setFlags} disabled={w.busy} />
        {flagsChanged && (
          <Button variant="ghost" onClick={() => void saveFlags()} disabled={w.busy} data-agent-deducts-save>Save</Button>
        )}
      </div>
      {iCollected && flagsChanged && (
        <div style={{ fontSize: 11, color: '#6B7280' }}>Saving recalculates the agent share — only the difference is booked.</div>
      )}

      {iCollected && (
        <div data-agent-share-figures style={{ padding: '10px 14px', background: '#F7F5EE', borderRadius: 8 }}>
          {lastBasis && (
            <>
              {row('Invoice (after returns)', lastBasis.invoiceGross ?? 0)}
              {row('Our Price', lastBasis.ourPrice ?? 0)}
              {row('Excess', lastBasis.excess ?? 0)}
              {(lastBasis.vatDeducted ?? 0) > 0 && row('− VAT deducted', lastBasis.vatDeducted ?? 0)}
              {(lastBasis.cardFeesDeducted ?? 0) > 0 && row('− Card fees deducted', lastBasis.cardFeesDeducted ?? 0)}
              <div style={{ borderTop: '1px solid #E5E9EE', margin: '6px 0' }} />
            </>
          )}
          {row(`Agent share${lastBasis?.agentPct !== undefined ? ` (${lastBasis.agentPct}%)` : ''}`, st.share, true)}
          {row('Paid to agent', st.paid)}
          {st.offset > 0 && row('Offset against agent receivable', st.offset)}
          {st.repaid > 0 && row('Repaid by agent', st.repaid)}
          {st.outstanding >= 0
            ? row('Outstanding (we owe the agent)', st.outstanding, true, st.outstanding > 0.0005 ? '#AA6E6E' : '#6B7280')
            : row('Reclaim (agent owes back)', -st.outstanding, true, '#AA6E6E')}
        </div>
      )}

      <WriteError text={w.fehler} />

      {iCollected && !form && (
        <div className="flex flex-wrap gap-2">
          {st.outstanding > 0.0005 && (
            <Button variant="primary" onClick={() => open('pay')} disabled={w.busy} data-agent-share-pay>Pay agent share</Button>
          )}
          {st.outstanding > 0.0005 && offsetTargets.length > 0 && (
            <Button variant="ghost" onClick={() => open('offset')} disabled={w.busy} data-agent-share-offset>Offset against agent receivable</Button>
          )}
          {st.outstanding < -0.0005 && (
            <Button variant="primary" onClick={() => open('repay')} disabled={w.busy} data-agent-share-repay>Record repayment by agent</Button>
          )}
          {st.outstanding < -0.0005 && reclaimTargets.length > 0 && (
            <Button variant="ghost" onClick={() => open('offset_reclaim')} disabled={w.busy} data-agent-share-offset-reclaim>Offset against agent share</Button>
          )}
        </div>
      )}

      {form && (
        <div data-agent-share-form style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 10, border: '1px solid #E5E9EE', borderRadius: 8 }}>
          {form === 'offset' && (
            <label style={{ fontSize: 12 }}>
              <span style={{ color: '#6B7280', display: 'block', marginBottom: 4 }}>Agent receivable (sold, agent collected, not invoiced)</span>
              <select value={target} onChange={(e) => setTarget(e.target.value)} data-agent-share-target style={{ width: '100%', padding: 6 }}>
                {offsetTargets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.transferNumber} — open {((t.settlementAmount || 0) - (t.settlementPaidAmount || 0)).toFixed(3)} BHD
                  </option>
                ))}
              </select>
            </label>
          )}
          <label style={{ fontSize: 12 }}>
            <span style={{ color: '#6B7280', display: 'block', marginBottom: 4 }}>Amount (BHD)</span>
            <input type="number" step="0.001" value={amount || ''} onChange={(e) => setAmount(Number(e.target.value))}
              data-agent-share-amount style={{ width: '100%', padding: 6 }} />
          </label>
          <label style={{ fontSize: 12 }}>
            <span style={{ color: '#6B7280', display: 'block', marginBottom: 4 }}>{form === 'offset' || form === 'offset_reclaim' ? 'Offset date' : 'Payment date'}</span>
            <input type="date" value={date} max={todayIso()} onChange={(e) => setDate(e.target.value)}
              data-agent-share-date style={{ width: '100%', padding: 6 }} />
          </label>
          {form === 'offset_reclaim' && (
            <label style={{ fontSize: 12 }}>
              <span style={{ color: '#6B7280', display: 'block', marginBottom: 4 }}>Open agent share (I collected, same agent)</span>
              <select value={target} onChange={(e) => setTarget(e.target.value)} data-agent-share-target style={{ width: '100%', padding: 6 }}>
                {reclaimTargets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.transferNumber} — open {(t.agentShare?.outstanding ?? 0).toFixed(3)} BHD
                  </option>
                ))}
              </select>
            </label>
          )}
          {form !== 'offset' && form !== 'offset_reclaim' && (
            <label style={{ fontSize: 12 }}>
              <span style={{ color: '#6B7280', display: 'block', marginBottom: 4 }}>Payment method</span>
              <select value={method} onChange={(e) => setMethod(e.target.value as 'cash' | 'bank' | 'benefit')}
                data-agent-share-method style={{ width: '100%', padding: 6 }}>
                <option value="cash">Cash</option>
                <option value="bank">Bank</option>
                <option value="benefit">Benefit</option>
              </select>
            </label>
          )}
          <label style={{ fontSize: 12 }}>
            <span style={{ color: '#6B7280', display: 'block', marginBottom: 4 }}>Note (optional)</span>
            <input type="text" value={note} onChange={(e) => setNote(e.target.value)} style={{ width: '100%', padding: 6 }} />
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setForm(null)}>Cancel</Button>
            <Button variant="primary" onClick={() => void submit()} disabled={w.busy || !(amount > 0) || ((form === 'offset' || form === 'offset_reclaim') && !target)}
              data-agent-share-confirm>
              {form === 'pay' ? 'Pay' : form === 'repay' ? 'Record repayment' : 'Offset'}
            </Button>
          </div>
        </div>
      )}

      {iCollected && mine.length > 0 && (
        <div data-agent-share-history style={{ borderTop: '1px solid #F0F2F5', paddingTop: 8 }}>
          {mine.map((m) => (
            <div key={m.id} className="flex justify-between items-center" style={{ fontSize: 12, padding: '3px 0',
              color: m.reversedAt ? '#9CA3AF' : '#0F0F10', textDecoration: m.reversedAt ? 'line-through' : 'none' }}>
              <span>
                {m.occurredAt.slice(0, 10)} · {m.method === 'offset' && m.kind === 'PAYMENT' ? 'Offset against agent reclaim'
                  : m.method === 'offset' && m.kind === 'REPAYMENT' ? 'Reclaim offset against agent share' : (KIND_LABEL[m.kind] ?? m.kind)}
                {m.kind === 'SHARE' && m.amount < 0 ? ' (reduced)' : ''}
                {m.method && m.kind !== 'OFFSET' && m.method !== 'offset' ? ` · ${m.method}` : ''}
                {m.targetTransferId ? ` · ${transfers.find((t) => t.id === m.targetTransferId)?.transferNumber ?? ''}` : ''}
                {m.reversedAt ? ` · reversed: ${m.reverseReason ?? ''}` : ''}
              </span>
              <span className="flex items-center gap-2">
                <span className="font-mono"><Bhd v={m.amount}/></span>
                {/* v0.8.123 — Auszahlung/Rückzahlung mit echtem Geld: Weg korrigieren (Originaltag, Grund). */}
                {(m.kind === 'PAYMENT' || m.kind === 'REPAYMENT') && !m.reversedAt && m.method && m.method !== 'offset' && (
                  <ChangePaymentMethod kind="agent_share" paymentId={m.id} currentMethod={m.method}
                    revision={transfer.revision} onDone={() => loadTransfers()} />
                )}
                {m.kind !== 'SHARE' && !m.reversedAt && reversing === m.id && (
                  <>
                    <input type="text" placeholder="Reason" value={reason} onChange={(e) => setReason(e.target.value)}
                      data-agent-share-reverse-reason style={{ fontSize: 11, padding: 3, width: 140 }} />
                    <button onClick={() => void reverse(m.id)} disabled={w.busy || !reason.trim()} data-agent-share-reverse-confirm
                      style={{ fontSize: 11, color: '#DC2626', background: 'none', border: 'none', cursor: 'pointer' }}>Confirm</button>
                  </>
                )}
                {m.kind !== 'SHARE' && !m.reversedAt && reversing !== m.id && (
                  <button onClick={() => { w.clear(); setReversing(m.id); setReason(''); }} disabled={w.busy} data-agent-share-reverse
                    style={{ fontSize: 11, color: '#DC2626', background: 'none', border: 'none', cursor: 'pointer' }}>Reverse</button>
                )}
              </span>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
