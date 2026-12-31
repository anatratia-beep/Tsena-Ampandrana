// Règlement avec le livreur (étape après « retour confirmé ») : une ou plusieurs commandes du même livreur réglées
// en une fois — articles et frais séparés, frais du livreur (retenus, payés à part, différés), montant remis.
import { useState } from 'react';
import { bizNow, get, save, useTable } from '../lib/db';
import { useCan } from '../lib/auth';
import { fmtAr, parseNum, parseAr } from '../lib/catalog';
import { courierSplit, orderLabel, type Courier, type Order } from '../lib/orders';
import { ACCOUNTS, ACCOUNT_IDS, addDays, courierBalance, dayOf, mondayOf, settleCourier, cancelCourierSettlement, today, type AccountId, type CourierSettlement } from '../lib/money';

/**
 * « Argent déjà reçu » : s'applique seulement aux commandes livrées avant le vendredi de la semaine dernière (leur argent,
 * 1er et 2ème paiement compris, a déjà été remis). Celles de vendredi, samedi et de cette semaine entrent en caisse normalement
 * (2ème paiement de vendredi, 1er et 2ème paiement de samedi tombent cette semaine).
 */
const oldCutoff = () => addDays(mondayOf(today()), -3);
const isOld = (o: Order) => dayOf(o.returnedAt || o.dispatchedAt || o.createdAt) < oldCutoff();
const ddmm = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
import { Button, Confirm, Modal, SelectField, TextField, fmtDateTime, toast } from '../ui/kit';
import { Icon } from '../ui/icons';

type FeeMode = 'retenue' | 'apart' | 'plustard';

/** Ce que chaque commande représente pour le livreur (a → e). */
export function settleRow(o: Order) {
  const x = courierSplit(o);
  const prepaid = (o.payments || []).filter((p) => p.receivedBy === 'shop').reduce((s, p) => s + p.amount, 0);
  const e = x.toCollect + x.feeKept;
  const c = e + prepaid;
  return { o, x, prepaid, a: c - x.fee, c, e };
}

export function SettleModal({ courier, orders, onClose, onDone }: { courier: Courier; orders: Order[]; onClose: () => void; onDone?: () => void }) {
  const b = courierBalance(courier.id);
  const all = orders.map(settleRow);
  const hasOld = all.some((r) => isOld(r.o));
  const [alreadyPick, setAlready] = useState(false);
  const already = hasOld && alreadyPick;
  // Cochée : les anciennes commandes sont réglées à part (sans caisse) ; le calcul ci-dessous ne porte que sur les autres.
  const oldRows = already ? all.filter((r) => isOld(r.o)) : [];
  const rows = already ? all.filter((r) => !isOld(r.o)) : all;
  const oldNet = oldRows.reduce((t, r) => t + r.x.toCollect - r.x.feeOwed, 0);
  const [mode, setMode] = useState<FeeMode>('retenue');
  const [feeAccount, setFeeAccount] = useState<AccountId>('cash');
  const [amount, setAmount] = useState<string | null>(null);
  const [account, setAccount] = useState<AccountId>('cash');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const collect = rows.reduce((t, r) => t + r.x.toCollect, 0);
  const feeKept = rows.reduce((t, r) => t + r.x.feeKept, 0);
  const feeAll = rows.reduce((t, r) => t + r.x.fee, 0);
  const feeOwed = rows.reduce((t, r) => t + r.x.feeOwed, 0);
  const inHand = collect + feeKept;
  const expected = Math.max(0, b.carry + (mode === 'retenue' ? collect - feeOwed : inHand));
  const none = !rows.length; // seulement des anciennes commandes (argent déjà reçu)
  const n = none ? 0 : amount == null ? expected : parseAr(amount) ?? 0;
  const payFees = !none && mode === 'apart' ? feeAll : 0;
  const after = none ? b.carry : b.carry + collect - feeOwed - n + payFees;
  const gap = none ? 0 : n - expected;
  const tot = { a: rows.reduce((t, r) => t + r.a, 0), b: feeAll, c: rows.reduce((t, r) => t + r.c, 0), d: rows.reduce((t, r) => t + r.prepaid, 0) };
  const feeChoice = mode === 'apart' ? `apart:${feeAccount}` : mode;
  const setFeeChoice = (v: string) => { if (v.startsWith('apart:')) { setMode('apart'); setFeeAccount(v.slice(6) as AccountId); } else setMode(v as FeeMode); setAmount(null); };

  async function validate() {
    if (gap !== 0 && !note.trim()) { toast('Expliquez l’écart dans la remarque.', 'error'); return; }
    setBusy(true);
    try {
      const label = mode === 'retenue' ? 'frais retenus par le livreur' : mode === 'apart' ? `frais payés à part (${ACCOUNTS[feeAccount]})` : 'frais différés (compte du livreur)';
      if (oldRows.length) {
        await settleCourier(courier, oldRows.map((r) => r.o.id), oldNet, 'cash', [`${oldRows.length} ancienne(s) commande(s) · argent déjà reçu`, note.trim()].filter(Boolean).join(' · '), { alreadyReceived: true });
        const oldFee = oldRows.filter((r) => r.x.fee > 0).map((r) => ({ id: r.o.id, feeStatus: 'kept' as const }));
        if (oldFee.length) await save('orders', oldFee);
      }
      if (rows.length) {
      await settleCourier(courier, rows.map((r) => r.o.id), n, account, [`${rows.length} commande(s)`, label, note.trim()].filter(Boolean).join(' · '));
      if (payFees > 0) await settleCourier(courier, [], -payFees, feeAccount, 'Frais de livraison payés au livreur');
      const at = bizNow();
      const feeUpd = rows.filter((r) => r.x.fee > 0).map((r) => ({ id: r.o.id, feeStatus: mode === 'retenue' || (mode === 'plustard' && after <= 0 && gap <= -feeAll + 1) ? 'kept' as const : mode === 'apart' ? 'paid' as const : 'deferred' as const, ...(mode === 'apart' ? { feePaidAt: at, feePaidHow: ACCOUNTS[feeAccount] } : {}) }));
      if (feeUpd.length) await save('orders', feeUpd);
      }
      toast(`${all.length} commande(s) réglée(s) avec ${courier.name}`);
      onDone?.(); onClose();
    } catch (e: any) { toast(e?.message ?? String(e), 'error'); }
    setBusy(false);
  }

  return (
    <Modal wide title={`Règlement avec ${courier.name} — ${all.length} commande(s)`} onClose={onClose}
      footer={<><Button variant="ghost" onClick={onClose}>Annuler</Button><Button busy={busy} icon="check" disabled={!all.length || (gap !== 0 && !note.trim())} onClick={validate}>{none ? 'Valider (argent déjà reçu)' : `Valider le règlement (${fmtAr(n)})`}</Button></>}>
      <div className="stack">
        <ul className="settle-list">{[...oldRows, ...rows].map((r) => (
          <li key={r.o.id}>
            <div><strong>{r.o.number}</strong>{already && isOld(r.o) ? <> <span className="badge badge-neutral">déjà reçu · pas en caisse</span></> : null} <span className="small muted">{orderLabel(r.o)}</span>
              <div className="small muted">articles {fmtAr(r.a)} · frais {fmtAr(r.x.fee)}{r.prepaid ? ` · déjà payé ${fmtAr(r.prepaid)}` : ''}</div></div>
            <strong className="num">{fmtAr(r.e)}</strong>
          </li>
        ))}</ul>
        <div className="money-lines">
          <div><span>a. Articles</span><strong className="num">{fmtAr(tot.a)}</strong></div>
          <div><span>b. Frais de livraison</span><strong className="num">{fmtAr(tot.b)}</strong></div>
          <div className="ml-total"><span>c. Payé par les clients (a + b)</span><strong className="num">{fmtAr(tot.c)}</strong></div>
          <div><span>d. Déjà payé directement à la boutique</span><strong className="num">{tot.d ? '− ' + fmtAr(tot.d) : '—'}</strong></div>
          <div className="ml-strong"><span>e. Le livreur doit verser (frais compris)</span><strong className="num">{fmtAr(inHand)}</strong></div>
          {b.carry !== 0 && <div><span>Reste des fois précédentes</span><strong className="num">{b.carry > 0 ? '+ ' : '− '}{fmtAr(Math.abs(b.carry))}</strong></div>}
          <div><span>g. Frais qui reviennent au livreur{feeOwed ? ` (dont ${fmtAr(feeOwed)} payés à la boutique par le client)` : ''}</span><strong className="num">{fmtAr(feeAll)}</strong></div>
        </div>
        {hasOld && <label className="bulk-already" style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}><input type="checkbox" style={{ flex: 'none', marginTop: 4 }} checked={already} onChange={(e) => setAlready(e.target.checked)} />
          <span><strong>Argent déjà reçu pour les commandes d’avant le vendredi {ddmm(oldCutoff())} (ne pas ajouter à la caisse)</strong><br /><span className="small muted">Ces anciennes commandes sortent de « À régler » sans rien en caisse. Celles de vendredi, samedi et de cette semaine entrent en caisse normalement.</span></span></label>}
        {!none && <>
        <SelectField label="g. Les frais du livreur sont payés…" required value={feeChoice} onChange={setFeeChoice} options={[
          { value: 'retenue', label: 'Gardés par le livreur sur l’argent versé' },
          ...ACCOUNT_IDS.filter((x) => x !== 'bank').map((x) => ({ value: 'apart:' + x, label: `Payés à part — ${ACCOUNTS[x]}` })),
          { value: 'plustard', label: 'Différés (à payer au plus vite)' },
        ]} />
        <div className="ml-expected"><span>Le livreur doit vous remettre</span><strong className="num">{fmtAr(expected)}</strong></div>
        <div className="grid-2">
          <TextField label="f. Montant versé par le livreur (Ar)" required value={amount ?? String(expected)} onChange={setAmount} inputMode="numeric" />
          <SelectField label="Reçu sur" value={account} onChange={(v) => setAccount(v as AccountId)} options={ACCOUNT_IDS.map((a) => ({ value: a, label: ACCOUNTS[a] }))} />
        </div>
        </>}
        <TextField label={gap ? 'Remarque (écart)' : 'Remarque (facultatif)'} required={gap !== 0} value={note} onChange={setNote} />
        <div className={`notice ${gap === 0 && after === 0 ? 'notice-ok' : gap !== 0 ? 'notice-danger' : ''}`}><Icon name={gap === 0 ? 'check' : 'alert'} />
          <span>{gap !== 0 ? <><strong>Écart : {gap > 0 ? '+' : '−'} {fmtAr(Math.abs(gap))}</strong> par rapport à l’attendu. </> : null}
            {after === 0 ? 'Après validation, le compte du livreur est à zéro.' : after > 0 ? `Il restera ${fmtAr(after)} à verser par le livreur (au prochain règlement).` : `La boutique lui devra ${fmtAr(-after)} : à payer au plus vite (rappel jusqu’au paiement).`}</span></div>
      </div>
    </Modal>
  );
}

/**
 * Règlement groupé de plusieurs livreurs d'un coup (même calcul que le règlement d'un livreur, frais gardés par le livreur) :
 * pour chaque livreur, le montant attendu est enregistré comme versé sur le compte choisi.
 */
export function BulkSettleModal({ couriers, orders, onClose, onDone }: { couriers: Courier[]; orders: Order[]; onClose: () => void; onDone?: () => void }) {
  const [account, setAccount] = useState<AccountId>('cash');
  const hasOld = orders.some(isOld);
  const [alreadyPick, setAlready] = useState(false);
  const already = hasOld && alreadyPick;
  const [busy, setBusy] = useState(false);
  const groups = couriers.map((c) => {
    const os = orders.filter((o) => o.courierId === c.id), all = os.map(settleRow), b = courierBalance(c.id);
    const old = already ? all.filter((r) => isOld(r.o)) : [], rows = already ? all.filter((r) => !isOld(r.o)) : all;
    const collect = rows.reduce((t, r) => t + r.x.toCollect, 0), feeOwed = rows.reduce((t, r) => t + r.x.feeOwed, 0);
    return { c, all, old, rows, expected: rows.length ? Math.max(0, b.carry + collect - feeOwed) : 0, oldNet: old.reduce((t, r) => t + r.x.toCollect - r.x.feeOwed, 0) };
  }).filter((g) => g.all.length);
  const skipped = orders.filter((o) => !o.courierId || !couriers.some((c) => c.id === o.courierId)).length;
  const total = groups.reduce((t, g) => t + g.expected, 0), n = groups.reduce((t, g) => t + g.all.length, 0);
  async function validate() {
    setBusy(true);
    try {
      for (const g of groups) {
        if (g.old.length) await settleCourier(g.c, g.old.map((r) => r.o.id), g.oldNet, 'cash', `${g.old.length} ancienne(s) commande(s) · règlement groupé · argent déjà reçu`, { alreadyReceived: true });
        if (g.rows.length) await settleCourier(g.c, g.rows.map((r) => r.o.id), g.expected, account, `${g.rows.length} commande(s) · frais retenus par le livreur · règlement groupé`);
        const feeUpd = g.all.filter((r) => r.x.fee > 0).map((r) => ({ id: r.o.id, feeStatus: 'kept' as const }));
        if (feeUpd.length) await save('orders', feeUpd);
      }
      toast(`${n} commande(s) réglée(s) avec ${groups.length} livreur(s)`);
      onDone?.(); onClose();
    } catch (e: any) { toast(e?.message ?? String(e), 'error'); }
    setBusy(false);
  }
  return (
    <Modal wide title={`Règlement groupé — ${groups.length} livreur(s), ${n} commande(s)`} onClose={onClose}
      footer={<><Button variant="ghost" onClick={onClose}>Annuler</Button><Button busy={busy} icon="check" disabled={!groups.length} onClick={validate}>Tout valider ({fmtAr(total)})</Button></>}>
      <div className="stack">
        <div className="table-wrap"><table className="table table-grid">
          <thead><tr><th>Livreur</th><th className="t-num">Commandes</th><th className="t-num">Doit verser (frais gardés)</th></tr></thead>
          <tbody>{groups.map((g) => <tr key={g.c.id}><td><strong>{g.c.name}</strong></td><td className="t-num">{g.all.length}{g.old.length ? <div className="small muted">dont {g.old.length} déjà reçue(s)</div> : null}</td><td className="t-num"><strong>{fmtAr(g.expected)}</strong></td></tr>)}</tbody>
          <tfoot><tr className="t-total"><td>Total</td><td className="t-num">{n}</td><td className="t-num">{fmtAr(total)}</td></tr></tfoot>
        </table></div>
        {hasOld && <label className="bulk-already" style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}><input type="checkbox" style={{ flex: 'none', marginTop: 4 }} checked={already} onChange={(e) => setAlready(e.target.checked)} />
          <span><strong>Argent déjà reçu pour les commandes d’avant le vendredi {ddmm(oldCutoff())} (ne pas ajouter à la caisse)</strong><br /><span className="small muted">Ces anciennes commandes sortent de « À régler » sans rien en caisse. Celles de vendredi, samedi et de cette semaine entrent en caisse normalement.</span></span></label>}
        {total > 0 && <SelectField label="Argent reçu sur" value={account} onChange={(v) => setAccount(v as AccountId)} options={ACCOUNT_IDS.map((a) => ({ value: a, label: ACCOUNTS[a] }))} />}
        {skipped > 0 && <p className="small muted">{skipped} commande(s) sans livreur ne sont pas réglées ici.</p>}
        <div className="notice"><Icon name="alert" /><span>Chaque livreur est réglé avec le montant attendu, frais gardés par le livreur. Les commandes sortent de « À régler » et ne comptent plus comme « chez le livreur ». Pour un montant différent, réglez ce livreur seul (filtre Livreur).</span></div>
      </div>
    </Modal>
  );
}

/**
 * Règlements des 7 derniers jours (onglet « À régler ») : le responsable peut en annuler un fait par erreur
 * (ex. « argent déjà reçu » oublié). Ses commandes reviennent dans « À régler » ; on refait alors le règlement.
 */
export function RecentSettlements() {
  const can = useCan();
  const since = addDays(today(), -7);
  const list = useTable<CourierSettlement>('courierSettlements').filter((s) => dayOf(s.at) >= since).sort((a, b) => b.at.localeCompare(a.at));
  const [undo, setUndo] = useState<CourierSettlement | null>(null);
  const [open, setOpen] = useState(false);
  if (!list.length || !(can('handover.receive') || can('records.correct'))) return null;
  const name = (s: CourierSettlement) => get<Courier>('couriers', s.courierId)?.name ?? 'Livreur';
  return (
    <div className="card card-pad stack-s">
      <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Masquer' : 'Voir'} les derniers règlements ({list.length}) — pour annuler un règlement fait par erreur</button>
      {open && <ul className="list">{list.map((s) => (
        <li key={s.id} className="list-item">
          <div className="list-item-main"><span className="list-item-title">{name(s)} · {s.amount >= 0 ? `remis ${fmtAr(s.amount)}` : `payé au livreur ${fmtAr(-s.amount)}`}</span>
            <p className="small muted">{fmtDateTime(s.at)} · {s.orderIds.length} commande(s){s.userName ? ` · ${s.userName}` : ''}{s.note ? ` · ${s.note}` : ''}</p></div>
          <Button variant="ghost" icon="trash" onClick={() => setUndo(s)}>Annuler</Button>
        </li>))}</ul>}
      {undo && <Confirm title={`Annuler le règlement de ${name(undo)} du ${fmtDateTime(undo.at)} ?`} confirmLabel="Annuler ce règlement" danger onClose={() => setUndo(null)}
        message={`${undo.orderIds.length} commande(s) reviennent dans « À régler (livreur) » et l'argent est retiré de la caisse. Refaites ensuite le règlement (en cochant « Argent déjà reçu » si besoin).`}
        onConfirm={async () => { await cancelCourierSettlement(undo); toast('Règlement annulé : commandes de nouveau à régler'); }} />}
    </div>
  );
}
