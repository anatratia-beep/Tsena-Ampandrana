// Livraisons scannées : chaque ticket livraison porte un QR code (numéro de commande).
// On le scanne au moment où le colis sort : la commande s'ajoute à la liste du jour, exportable en Excel.
import { useMemo, useRef, useState } from 'react';
import { audit, currentUser } from '../lib/auth';
import { get, save, useTable } from '../lib/db';
import { fmtAr } from '../lib/catalog';
import { ORDER_STATUS, PAY_METHODS, fmtPhone, orderTotal, type Courier, type Order, type Zone } from '../lib/orders';
import { itemName } from '../lib/print/doc';
import { Badge, Button, IconButton, toast } from '../ui/kit';
import { ScanModal, canScanCamera } from '../ui/scan';
import { exportTables, type Col } from '../ui/table';
import { todayYmdLocal } from './Orders';

const ymdOf = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Touche physique → caractère, quelle que soit la disposition du clavier (AZERTY ou QWERTY) :
 * un lecteur de code-barres USB « tape » comme un clavier américain, ce qui donne « &é" » au lieu de « 123 » sur un Mac AZERTY.
 */
function keyChar(e: React.KeyboardEvent): string {
  const c = e.code;
  if (/^Key[A-Z]$/.test(c)) return c.slice(3);
  if (/^Digit\d$/.test(c)) return c.slice(5);
  if (/^Numpad\d$/.test(c)) return c.slice(6);
  if (c === 'Minus' || c === 'NumpadSubtract') return '-';
  return e.key.length === 1 ? e.key : '';
}

/** Commande correspondant au code lu : numéro (« V-H0162 ») ou lien de l'étiquette colis (…#/commandes/<id>). */
export function findScannedOrder(code: string, orders: Order[]): Order | undefined {
  const t = code.trim();
  const m = /commandes\/([^/?#\s]+)/.exec(t);
  if (m) return orders.find((o) => o.id === m[1]);
  const n = norm(t);
  if (!n) return undefined;
  return orders.find((o) => norm(o.number) === n);
}

const payOf = (o: Order) => [...new Set(o.payments.filter((p) => p.amount > 0).map((p) => PAY_METHODS[p.method] || p.method))].join(' + ');
const fee = (o: Order) => o.deliveryFee || 0;
const value = (o: Order) => Math.max(0, orderTotal(o) - fee(o));

const COLS: Col<Order>[] = [
  { key: 'h', label: 'Heure scan', value: (o) => new Date(o.scannedOutAt!).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }), width: 10 },
  { key: 'num', label: 'N° commande', value: (o) => o.number, width: 12 },
  { key: 'lieu', label: 'Lieu', value: (o) => [get<Zone>('zones', o.zoneId || '')?.name, o.place].filter(Boolean).join(' - '), width: 26 },
  { key: 'client', label: 'Client', value: (o) => o.name || '', width: 20 },
  { key: 'contact', label: 'Contact', value: (o) => (o.phone ? fmtPhone(o.phone) : ''), width: 16 },
  { key: 'livreur', label: 'Livreur', value: (o) => get<Courier>('couriers', o.courierId || '')?.name || '', width: 16 },
  { key: 'valeur', label: 'Valeur article', value, money: true, total: true },
  { key: 'articles', label: 'Articles', value: (o) => o.lines.map((l) => `${l.qty > 1 ? l.qty + ' x ' : ''}${itemName(l.variantId)}`).join(', '), width: 34 },
  { key: 'frais', label: 'Frais de livraison', value: fee, money: true, total: true },
  { key: 'status', label: 'Status', value: (o) => ORDER_STATUS[o.status]?.label || o.status, width: 18 },
  { key: 'pay', label: 'Moyen de paiement', value: payOf, width: 18 },
  { key: 'resp', label: 'Responsable', value: (o) => o.createdByName || '', width: 16 },
];

/** Moyen mobile de la commande (MVola / Orange Money) : celui qui a reçu le plus, sinon aucun. */
function mobileOf(o: Order): 'mvola' | 'orange' | '' {
  const m = { mvola: 0, orange: 0 };
  for (const p of o.payments) if (p.amount > 0 && (p.method === 'mvola' || p.method === 'orange')) m[p.method] += p.amount;
  return m.mvola || m.orange ? (m.mvola >= m.orange ? 'mvola' : 'orange') : '';
}
interface CourierRecap { name: string; n: number; value: number; fee: number; feeMvola: number; feeOrange: number }
function recapOf(rows: Order[]): CourierRecap[] {
  const by = new Map<string, CourierRecap>();
  for (const o of rows) {
    const name = get<Courier>('couriers', o.courierId || '')?.name || 'Sans livreur';
    const r = by.get(name) ?? { name, n: 0, value: 0, fee: 0, feeMvola: 0, feeOrange: 0 };
    r.n++; r.value += value(o); r.fee += fee(o);
    const mob = mobileOf(o);
    if (mob === 'mvola') r.feeMvola += fee(o); else if (mob === 'orange') r.feeOrange += fee(o);
    by.set(name, r);
  }
  return [...by.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name, 'fr'));
}
const RECAP_COLS: Col<CourierRecap>[] = [
  { key: 'name', label: 'Livreur', value: (r) => r.name, width: 18 },
  { key: 'n', label: 'Livraisons', value: (r) => r.n, num: true, total: true },
  { key: 'value', label: 'Valeur article', value: (r) => r.value, money: true, total: true },
  { key: 'fee', label: 'Frais de livraison', value: (r) => r.fee, money: true, total: true },
  { key: 'mvola', label: 'dont frais MVola', value: (r) => r.feeMvola, money: true, total: true },
  { key: 'orange', label: 'dont frais Orange Money', value: (r) => r.feeOrange, money: true, total: true },
];

export function ScanTab() {
  const orders = useTable<Order>('orders');
  const [day, setDay] = useState(todayYmdLocal());
  const [code, setCode] = useState('');
  const [cam, setCam] = useState(false);
  const [last, setLast] = useState<{ ok: boolean; text: string } | null>(null);
  const buf = useRef('');
  const input = useRef<HTMLInputElement>(null);
  const today = todayYmdLocal();

  const rows = useMemo(() => orders.filter((o) => o.scannedOutAt && ymdOf(o.scannedOutAt) === day)
    .sort((a, b) => b.scannedOutAt!.localeCompare(a.scannedOutAt!)), [orders, day]);

  const scan = async (raw: string) => {
    const t = raw.trim();
    if (!t) return;
    const o = findScannedOrder(t, orders);
    if (!o) { setLast({ ok: false, text: `Code inconnu : ${t.length > 30 ? '…' + t.slice(-20) : t}` }); toast(`Code inconnu : ${t}`, 'error'); return; }
    if (o.status === 'cancelled') { setLast({ ok: false, text: `${o.number} est annulée : pas ajoutée` }); toast(`${o.number} est annulée`, 'error'); return; }
    if (o.scannedOutAt && ymdOf(o.scannedOutAt) === today) { setLast({ ok: true, text: `${o.number} déjà dans la liste (${o.name || 'client'})` }); return; }
    const by = currentUser()?.fullName;
    await save('orders', { id: o.id, scannedOutAt: new Date().toISOString(), scannedOutBy: by });
    await audit('Livraison scannée', `${o.number} · ${o.name || ''}`);
    setLast({ ok: true, text: `${o.number} ajoutée : ${o.name || 'client'}` });
    if (day !== today) setDay(today);
  };

  const unscan = async (o: Order) => {
    await save('orders', { id: o.id, scannedOutAt: null as any, scannedOutBy: null as any });
    await audit('Livraison scannée retirée', o.number);
    toast(`${o.number} retirée de la liste`);
  };

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const v = buf.current.length >= code.length ? buf.current : code;
      buf.current = ''; setCode('');
      scan(v);
      return;
    }
    if (e.key === 'Backspace') { buf.current = buf.current.slice(0, -1); return; }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    buf.current += keyChar(e);
  };

  const recap = useMemo(() => recapOf(rows), [rows]);
  const tot = (f: (o: Order) => number) => rows.reduce((s, o) => s + f(o), 0);
  const display = (c: Col<Order>, o: Order) => (c.money ? fmtAr(c.value(o) as number) : c.value(o));

  return (
    <section className="card">
      <div className="card-pad stack-s">
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h2 style={{ margin: 0 }}>Livraisons scannées</h2>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <input type="date" aria-label="Jour" value={day} max={today} onChange={(e) => setDay(e.target.value || today)} />
            <Button variant="ghost" icon="download" disabled={!rows.length} onClick={() => exportTables(`Livraisons ${day}.xlsx`, [{ name: 'Livraisons', cols: COLS, rows: [...rows].reverse() }, { name: 'Récap livreurs', cols: RECAP_COLS, rows: recap }])}>Exporter Excel</Button>
          </div>
        </div>
        <p className="small muted" style={{ margin: 0 }}>Cliquez dans la case puis scannez le QR code du ticket livraison avec le lecteur : la commande s’ajoute à la liste du jour.</p>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div className="field" style={{ flex: '1 1 260px', margin: 0 }}>
            <input ref={input} autoFocus aria-label="Code scanné" placeholder="Scanner le ticket livraison (ou taper le n° + Entrée)…" value={code}
              onChange={(e) => { setCode(e.target.value); if (!e.target.value) buf.current = ''; }} onKeyDown={onKey} />
          </div>
          {canScanCamera() && <Button variant="ghost" icon="eye" onClick={() => setCam(true)}>Caméra</Button>}
        </div>
        {last && <div className={`notice ${last.ok ? 'notice-ok' : 'notice-danger'}`}><span>{last.text}</span></div>}
      </div>
      {rows.length > 0 && (
        <div className="card-pad" style={{ paddingTop: 0 }}>
          <h3 style={{ margin: '0 0 6px' }}>Récap par livreur</h3>
          <div className="table-wrap">
            <table className="table table-report">
              <thead><tr>{RECAP_COLS.map((c) => <th key={c.key} className={c.num || c.money ? 't-num' : ''}>{c.label}</th>)}</tr></thead>
              <tbody>
                {recap.map((r) => <tr key={r.name}>{RECAP_COLS.map((c) => { const v = c.value(r); return <td key={c.key} className={c.num || c.money ? 't-num' : ''}>{c.key === 'name' ? <strong>{v}</strong> : c.money ? (v ? fmtAr(v as number) : '—') : v}</td>; })}</tr>)}
                {recap.length > 1 && <tr className="t-total">{RECAP_COLS.map((c, i) => <td key={c.key} className={c.num || c.money ? 't-num' : ''}>{i === 0 ? 'Total' : c.money ? fmtAr(recap.reduce((t, r) => t + (c.value(r) as number), 0)) : recap.reduce((t, r) => t + (c.value(r) as number), 0)}</td>)}</tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {!rows.length ? <p className="card-pad small muted">Aucune livraison scannée {day === today ? "aujourd'hui" : 'ce jour-là'}.</p> : (
        <div className="table-wrap">
          <table className="table table-report">
            <thead><tr>{COLS.map((c) => <th key={c.key} className={c.money ? 't-num' : ''}>{c.label}</th>)}<th /></tr></thead>
            <tbody>
              {rows.map((o) => (
                <tr key={o.id}>
                  {COLS.map((c) => <td key={c.key} className={c.money ? 't-num' : ''}>{c.key === 'status' ? <Badge tone={ORDER_STATUS[o.status]?.tone}>{display(c, o)}</Badge> : display(c, o)}</td>)}
                  <td className="t-actions"><IconButton icon="x" label="Retirer de la liste" onClick={() => unscan(o)} /></td>
                </tr>
              ))}
              <tr className="t-total">
                {COLS.map((c, i) => <td key={c.key} className={c.money ? 't-num' : ''}>{i === 0 ? `Total (${rows.length})` : c.key === 'valeur' ? fmtAr(tot(value)) : c.key === 'frais' ? fmtAr(tot(fee)) : ''}</td>)}
                <td />
              </tr>
            </tbody>
          </table>
        </div>
      )}
      {cam && <ScanModal title="Scanner les tickets livraison" onClose={() => { setCam(false); input.current?.focus(); }} onCode={scan} />}
    </section>
  );
}
