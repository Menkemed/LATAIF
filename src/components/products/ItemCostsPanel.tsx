// ADDITIONAL COSTS & ITEM HISTORY (Owner 11.12.2026) — „Costs & History" am Artikel.
// Chronologisch: Zusatzkosten (immer eine Ausgabe), Arbeiten ohne Kosten, Reparaturen (die bisherige „Repair History").
// Übersicht: Einkaufspreis, Zusatzkosten, Artikelkosten gesamt, Lagerwert, tatsächlicher Gewinn nach Verkauf.
// Erfassen/Ändern/Entfernen: ADMIN oder MANAGER; am Primary `changeItemCostsOnPrimary`, am PC2 der Fernbefehl `item_costs.change`
// (dieselbe Hausfolge am Primary). Gelesen über `item_costs.product.get`.
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { v4 as uuid } from 'uuid';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { useSharedRead } from '@/core/data/shared-read';
import { useSharedWrites, fehlertext } from '@/core/data/shared-write';
import {
  ITEM_COST_CATEGORIES, ITEM_COST_CATEGORY_LABEL, changeItemCostsOnPrimary, itemCostsFor,
  type ItemCostCategory, type ItemCostInput, type ItemCostResult, type ItemCostsRead, type ItemHistoryRow,
} from '@/core/products/item-costs';

const EMPTY: ItemCostsRead = { rows: [], summary: { purchasePrice: 0, additionalExpenses: 0, totalItemCosts: 0, inventoryValue: 0, soldQuantity: 0, soldNetRevenue: 0, soldCost: 0, actualProfit: null, capitalizedRepairs: 0 } };
const today = (): string => new Date().toISOString().slice(0, 10);
const fmt = (n: number): string => n.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
type Mode = 'add' | 'link' | 'note';

interface Other { id: string; sku: string }

export function ItemCostsPanel({ productId, sku, canEdit, onChanged }: { productId: string; sku: string; canEdit: boolean; onChanged: () => void }) {
  const navigate = useNavigate();
  const w = useSharedWrites();
  const [refresh, setRefresh] = useState(0);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [open, setOpen] = useState<Mode | null>(null);
  const [edit, setEdit] = useState<ItemHistoryRow | null>(null);
  const [otherSku, setOtherSku] = useState('');
  // Alles über EINE Auskunft — am PC2 vom Primary (keine lokale Datenbank): Historie, und bei offener Maske Lieferanten,
  // verknüpfbare Ausgaben und der Artikel zur eingegebenen SKU.
  const choices = !!open || !!edit;
  const lookupSku = open ? otherSku.trim() : '';
  const data = useSharedRead<ItemCostsRead>('item_costs.product.get', { productId, choices, lookupSku, r: refresh },
    (ctx) => itemCostsFor(ctx, productId, { choices, lookupSku }), EMPTY, [productId, choices, lookupSku, refresh]);
  const [actionId, setActionId] = useState('');
  const [category, setCategory] = useState<ItemCostCategory>('SHIPPING');
  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(today());
  const [supplierId, setSupplierId] = useState('');
  const [paidNow, setPaidNow] = useState(false);
  const [method, setMethod] = useState('bank');
  const [expenseId, setExpenseId] = useState('');
  const [others, setOthers] = useState<Other[]>([]);
  const [split, setSplit] = useState<'equal' | 'manual'>('equal');
  const [shares, setShares] = useState<string[]>([]);
  const [remove, setRemove] = useState<ItemHistoryRow | null>(null);
  const [reason, setReason] = useState('');
  const reload = (): void => { setRefresh((r) => r + 1); onChanged(); };

  const suppliers = data.choices?.suppliers ?? [];
  const expenses = data.choices?.expenses ?? [];

  const items = [{ id: productId, sku }, ...others];
  const s = data.summary;

  function start(m: Mode): void {
    w.clear(); setMsg(null); setActionId(uuid()); setCategory(m === 'note' ? 'POLISHING' : 'SHIPPING'); setDescription(''); setAmount('');
    setDate(today()); setSupplierId(''); setPaidNow(false); setMethod('bank'); setExpenseId(''); setOthers([]); setOtherSku('');
    setSplit('equal'); setShares([]); setOpen(m);
  }

  function addOther(): void {
    const v = otherSku.trim();
    if (!v) return;
    const p = data.choices?.lookup;
    if (!p || (p.sku !== v && p.id !== v)) { setMsg({ text: `No item with SKU ${v}`, ok: false }); return; }
    if (items.some((i) => i.id === p.id)) { setOtherSku(''); return; }
    setOthers([...others, { id: p.id, sku: p.sku }]); setOtherSku(''); setMsg(null);
  }

  async function send(input: ItemCostInput, op = 'item_costs.change'): Promise<ItemCostResult | null> {
    const out = await w.save<ItemCostResult>(op, { local: () => changeItemCostsOnPrimary(input, reload), remote: () => input as Record<string, unknown> });
    if (out.kind !== 'ok') { setMsg({ text: fehlertext(out), ok: false }); return null; }
    reload();
    return out.value;
  }

  async function save(): Promise<void> {
    if (!open) return;
    const base: ItemCostInput = { actionId, action: open, productIds: items.map((i) => i.id), category, description };
    if (supplierId) base.supplierId = supplierId;
    if (items.length > 1) { base.split = split; if (split === 'manual') base.shares = shares.map((x) => Number(x) || 0); }
    if (open === 'add') Object.assign(base, { amount: Number(amount), entryDate: date, paidNow, paymentMethod: method });
    if (open === 'link') base.expenseId = expenseId;
    if (open === 'note') base.entryDate = date;
    const r = await send(base);
    if (!r) return;
    setMsg({ text: r.expenseNumber ? `${r.expenseNumber} · assigned to ${r.entryIds.length} item(s)` : 'Work recorded (no cost)', ok: true });
    setOpen(null);
  }

  async function saveEdit(): Promise<void> {
    if (!edit) return;
    const input: ItemCostInput = { action: 'update', entryId: edit.id, expectedRevision: edit.revision, category, description, supplierId };
    if (edit.kind === 'WORK') input.entryDate = date;
    if (edit.shared > 1 && shares.length === edit.shared && shares.some((x) => x !== '')) input.shares = shares.map((x) => Number(x) || 0);
    const r = await send(input);
    if (!r) return;
    setMsg({ text: 'Entry changed', ok: true }); setEdit(null);
  }

  async function confirmRemove(): Promise<void> {
    if (!remove) return;
    const r = await send({ action: 'remove', entryId: remove.id, expectedRevision: remove.revision, reason });
    if (!r) return;
    setMsg({ text: remove.expenseNumber && remove.origin === 'CREATED' ? `Removed · ${remove.expenseNumber} cancelled` : 'Removed', ok: true });
    setRemove(null);
  }

  function startEdit(r: ItemHistoryRow): void {
    w.clear(); setMsg(null); setCategory(r.category as ItemCostCategory); setDescription(r.description); setDate(r.date);
    setSupplierId(r.supplierId ?? ''); setShares([]); setEdit(r);
  }

  const total = Number(amount) || 0;
  const equalShare = items.length > 0 ? Math.floor((total * 1000) / items.length) / 1000 : 0;
  const busy = w.busy;

  return (
    <Card style={{ marginTop: 24 }} data-item-costs>
      <div className="flex justify-between items-center">
        <span className="text-overline">COSTS &amp; HISTORY</span>
        {canEdit && (
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => start('add')} data-item-cost-add>Add cost</Button>
            <Button variant="secondary" onClick={() => start('link')} data-item-cost-link>Link expense</Button>
            <Button variant="secondary" onClick={() => start('note')} data-item-cost-note>Work without cost</Button>
          </div>
        )}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 12, marginTop: 14 }} data-item-cost-summary>
        {[
          ['Purchase Price', fmt(s.purchasePrice)],
          ['Total Additional Expenses', fmt(s.additionalExpenses)],
          ['Total Item Costs', fmt(s.totalItemCosts)],
          ['Inventory Value', fmt(s.inventoryValue)],
          ['Actual Profit', s.actualProfit === null ? '— (not sold)' : fmt(s.actualProfit)],
        ].map(([k, v]) => (
          <div key={k} style={{ padding: '10px 12px', border: '1px solid #E5E9EE', borderRadius: 8 }}>
            <div style={{ fontSize: 11, color: '#6B7280' }}>{k}</div>
            <div className="font-mono" style={{ fontSize: 14, color: '#0F0F10', marginTop: 4 }}>{v}{v.startsWith('—') ? '' : ' BHD'}</div>
          </div>
        ))}
      </div>
      <div style={{ fontSize: 11, color: '#9CA3AF', marginTop: 6 }}>
        Additional costs are expenses: purchase price, inventory value and the margin VAT stay unchanged; they reduce the actual profit only.
        {s.capitalizedRepairs > 0 && ` Older repair costs of ${fmt(s.capitalizedRepairs)} BHD are already part of the purchase price (not counted twice).`}
        {s.soldQuantity > 0 && ` Sold ${s.soldQuantity}: net ${fmt(s.soldNetRevenue)} − cost ${fmt(s.soldCost)} − additional ${fmt(s.additionalExpenses)}.`}
      </div>

      {msg && <div style={{ marginTop: 10, fontSize: 12, color: msg.ok ? '#15803D' : '#B91C1C' }} data-item-cost-msg>{msg.text}</div>}

      <div style={{ marginTop: 12 }}>
        {data.rows.length === 0 && <div style={{ fontSize: 12, color: '#9CA3AF', padding: '8px 0' }}>No costs or work recorded yet.</div>}
        {data.rows.map((r) => (
          <div key={`${r.kind}-${r.id}`} data-item-cost-row={r.kind} data-item-cost-status={r.status} data-item-cost-id={r.id}
            style={{ display: 'grid', gridTemplateColumns: '90px 130px 1fr 120px 110px 130px', gap: 12, alignItems: 'center', padding: '10px 4px',
              borderBottom: '1px solid #F3F4F6', opacity: r.status === 'REMOVED' ? 0.5 : 1 }}>
            <span style={{ fontSize: 12, color: '#6B7280' }}>{r.date || '—'}</span>
            <span style={{ fontSize: 12 }}>
              {r.kind === 'REPAIR' ? (r.scope === 'CUSTOMER' ? 'Repair (customer)' : 'Repair') : ITEM_COST_CATEGORY_LABEL[r.category as ItemCostCategory] ?? r.category}
            </span>
            <span style={{ fontSize: 13 }}>
              {r.description || '—'}
              {r.status === 'REMOVED' && <span style={{ fontSize: 11, color: '#B91C1C' }}> · removed{r.removeReason ? ` (${r.removeReason})` : ''}</span>}
              {r.kind === 'WORK' && <span style={{ fontSize: 11, color: '#6B7280' }}> · no cost</span>}
              {r.shared > 1 && <span style={{ fontSize: 11, color: '#6B7280' }}> · share of {r.shared} items</span>}
              {r.capitalized && <span style={{ fontSize: 11, color: '#6B7280' }}> · in purchase price (older repair)</span>}
            </span>
            <span style={{ fontSize: 12, color: '#6B7280' }}>{r.supplier ?? '—'}</span>
            <span className="font-mono" style={{ fontSize: 12, textAlign: 'right' }}>{r.kind === 'WORK' ? '—' : `${fmt(r.amount)}`}</span>
            <span style={{ fontSize: 12, textAlign: 'right' }}>
              {r.kind === 'REPAIR'
                ? <a style={{ cursor: 'pointer', color: '#715DE3' }} onClick={() => navigate(`/repairs/${r.repairId}`)}>{r.repairNumber}</a>
                : <>
                    {r.expenseNumber && <span className="font-mono" style={{ color: '#6B7280' }}>{r.expenseNumber} </span>}
                    {canEdit && r.status === 'ACTIVE' && (
                      <>
                        <a style={{ cursor: 'pointer', color: '#715DE3' }} onClick={() => startEdit(r)} data-item-cost-edit>Edit</a>{' · '}
                        <a style={{ cursor: 'pointer', color: '#B91C1C' }} onClick={() => { w.clear(); setReason(''); setMsg(null); setRemove(r); }} data-item-cost-remove>Remove</a>
                      </>
                    )}
                  </>}
            </span>
          </div>
        ))}
      </div>

      {open && (
        <Modal open onClose={() => setOpen(null)} title={open === 'add' ? 'Add cost' : open === 'link' ? 'Link an existing expense' : 'Work without cost'} width={600}>
          <div className="flex flex-col gap-3">
            {open === 'link' && (
              <label className="flex flex-col gap-1">
                <span className="text-overline">EXPENSE</span>
                <select value={expenseId} onChange={(e) => setExpenseId(e.target.value)} data-item-cost-expense>
                  <option value="">— choose —</option>
                  {expenses.map((x) => (
                    <option key={x.id} value={x.id}>{x.number} · {x.date} · {x.category} · {fmt(x.amount)} · {x.description}</option>
                  ))}
                </select>
              </label>
            )}
            <label className="flex flex-col gap-1">
              <span className="text-overline">CATEGORY</span>
              <select value={category} onChange={(e) => setCategory(e.target.value as ItemCostCategory)} data-item-cost-category>
                {ITEM_COST_CATEGORIES.map((c) => <option key={c} value={c}>{ITEM_COST_CATEGORY_LABEL[c]}</option>)}
              </select>
            </label>
            <Input label="Description" value={description} onChange={(e) => setDescription(e.target.value)} data-item-cost-description />
            {open === 'add' && <Input label="Amount (BHD)" type="number" step="0.001" value={amount} onChange={(e) => setAmount(e.target.value)} data-item-cost-amount />}
            {open !== 'link' && <Input label="Date" type="date" value={date} onChange={(e) => setDate(e.target.value)} data-item-cost-date />}
            <label className="flex flex-col gap-1">
              <span className="text-overline">SUPPLIER / PROVIDER</span>
              <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)} data-item-cost-supplier>
                <option value="">— none —</option>
                {suppliers.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
            </label>
            {open === 'add' && (
              <div className="flex gap-3 items-center">
                <label className="flex gap-2 items-center"><input type="checkbox" checked={paidNow} onChange={(e) => setPaidNow(e.target.checked)} data-item-cost-paid /> Paid now</label>
                {paidNow && (
                  <select value={method} onChange={(e) => setMethod(e.target.value)} data-item-cost-method>
                    <option value="cash">Cash</option><option value="bank">Bank</option><option value="benefit">Benefit</option>
                  </select>
                )}
              </div>
            )}
            <div>
              <span className="text-overline">ITEMS</span>
              <div style={{ fontSize: 12, marginTop: 4 }}>
                {items.map((i, k) => (
                  <div key={i.id} className="flex gap-2 items-center" style={{ padding: '2px 0' }}>
                    <span className="font-mono">{i.sku}</span>
                    {k > 0 && <a style={{ cursor: 'pointer', color: '#B91C1C' }} onClick={() => setOthers(others.filter((o) => o.id !== i.id))}>remove</a>}
                    {open !== 'note' && items.length > 1 && split === 'manual' && (
                      <input style={{ width: 110 }} type="number" step="0.001" value={shares[k] ?? ''} data-item-cost-share={k}
                        onChange={(e) => { const n = [...shares]; n[k] = e.target.value; setShares(n); }} />
                    )}
                    {open === 'add' && items.length > 1 && split === 'equal' && (
                      <span style={{ color: '#6B7280' }}>{fmt(k === items.length - 1 ? Math.round((total - equalShare * (items.length - 1)) * 1000) / 1000 : equalShare)}</span>
                    )}
                  </div>
                ))}
              </div>
              <div className="flex gap-2 items-center" style={{ marginTop: 6 }}>
                <input placeholder="Add item by SKU" value={otherSku} onChange={(e) => setOtherSku(e.target.value)} data-item-cost-other
                  onKeyDown={(e) => { if (e.key === 'Enter') addOther(); }} />
                <Button variant="secondary" onClick={addOther}>Add item</Button>
                {open !== 'note' && items.length > 1 && (
                  <select value={split} onChange={(e) => setSplit(e.target.value as 'equal' | 'manual')} data-item-cost-split>
                    <option value="equal">Split equally</option><option value="manual">Split manually</option>
                  </select>
                )}
              </div>
            </div>
            {msg && !msg.ok && <div style={{ fontSize: 12, color: '#B91C1C' }}>{msg.text}</div>}
            <div className="flex justify-end gap-3">
              <Button variant="secondary" onClick={() => setOpen(null)}>Cancel</Button>
              <Button onClick={save} disabled={busy} data-item-cost-save>{open === 'add' ? 'Book expense' : open === 'link' ? 'Link' : 'Record'}</Button>
            </div>
          </div>
        </Modal>
      )}

      {edit && (
        <Modal open onClose={() => setEdit(null)} title="Edit entry" width={520}>
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-overline">CATEGORY</span>
              <select value={category} onChange={(e) => setCategory(e.target.value as ItemCostCategory)} data-item-cost-category>
                {ITEM_COST_CATEGORIES.map((c) => <option key={c} value={c}>{ITEM_COST_CATEGORY_LABEL[c]}</option>)}
              </select>
            </label>
            <Input label="Description" value={description} onChange={(e) => setDescription(e.target.value)} data-item-cost-description />
            {edit.kind === 'WORK' && <Input label="Date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />}
            <label className="flex flex-col gap-1">
              <span className="text-overline">SUPPLIER / PROVIDER</span>
              <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                <option value="">— none —</option>
                {suppliers.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
            </label>
            {edit.shared > 1 && (
              <div style={{ fontSize: 12 }}>
                <span className="text-overline">SHARES ({edit.expenseNumber}, {edit.shared} items, in order of entry — empty keeps them)</span>
                <div className="flex gap-2" style={{ marginTop: 4 }}>
                  {Array.from({ length: edit.shared }, (_, k) => (
                    <input key={k} style={{ width: 100 }} type="number" step="0.001" value={shares[k] ?? ''}
                      onChange={(e) => { const n = [...shares]; while (n.length < edit.shared) n.push(''); n[k] = e.target.value; setShares(n); }} />
                  ))}
                </div>
              </div>
            )}
            <div style={{ fontSize: 11, color: '#9CA3AF' }}>The amount and date of a cost are those of its expense — change them in Expenses; the items follow.</div>
            {msg && !msg.ok && <div style={{ fontSize: 12, color: '#B91C1C' }}>{msg.text}</div>}
            <div className="flex justify-end gap-3">
              <Button variant="secondary" onClick={() => setEdit(null)}>Cancel</Button>
              <Button onClick={saveEdit} disabled={busy} data-item-cost-save-edit>Save</Button>
            </div>
          </div>
        </Modal>
      )}

      {remove && (
        <Modal open onClose={() => setRemove(null)} title="Remove entry" width={520}>
          <div className="flex flex-col gap-3">
            <div style={{ fontSize: 13 }}>
              {remove.origin === 'CREATED' && remove.expenseNumber
                ? `${remove.expenseNumber} was booked for this cost: it is cancelled with it (only while unpaid)${remove.shared > 1 ? `, for all ${remove.shared} items` : ''}.`
                : remove.origin === 'LINKED' ? `The link to ${remove.expenseNumber ?? 'the expense'} is removed${remove.shared > 1 ? ` for all ${remove.shared} items` : ''}; the expense stays.`
                : 'The entry is removed (no booking).'}
            </div>
            <Input label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} data-item-cost-reason />
            {msg && !msg.ok && <div style={{ fontSize: 12, color: '#B91C1C' }}>{msg.text}</div>}
            <div className="flex justify-end gap-3">
              <Button variant="secondary" onClick={() => setRemove(null)}>Cancel</Button>
              <Button variant="danger" onClick={confirmRemove} disabled={busy} data-item-cost-confirm-remove>Remove</Button>
            </div>
          </div>
        </Modal>
      )}
    </Card>
  );
}
