// Livraisons scannées : chaque ticket livraison porte un QR code (numéro de commande).
// On le scanne au moment où le colis sort : la commande s'ajoute à la liste du jour, exportable en Excel.
import { useEffect, useMemo, useRef, useState } from 'react';
import { audit, currentUser } from '../lib/auth';
import { get, save, useTable } from '../lib/db';
import { fmtAr } from '../lib/catalog';
import { ORDER_STATUS, PAY_METHODS, fmtPhone, orderTotal, type Courier, type Order, type Zone } from '../lib/orders';
import { itemName } from '../lib/print/doc';
import { Badge, Button, IconButton, toast } from '../ui/kit';
import { ScanModal, canScanCamera } from '../ui/scan';
import { exportTables, type Col } from '../ui/table';
import { todayYmdLocal } from './Orders';
import { FeeBoard } from './Recap';
import { daySynthesis } from '../lib/synthesis';

const ymdOf = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Touche physique → caractère, quelle que soit la disposition du clavier (AZERTY ou QWERTY) :
 * un lecteur de code-barres USB « tape » comme un clavier américain, ce qui donne « &é" » au lieu de « 123 » sur un Mac AZERTY.
 */
function keyChar(e: KeyboardEvent): string {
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

type Synth = ReturnType<typeof daySynthesis>;
type RecapRow = Synth['couriers'][number];
/** Mêmes colonnes que « Récap livraison » (pour l'export Excel). */
const RECAP_COLS: Col<RecapRow>[] = [
  { key: 'name', label: 'Livreur', value: (r) => r.name, width: 18 },
  { key: 'n', label: 'Colis', value: (r) => r.count, num: true },
  { key: 'value', label: 'Total commandes (sans frais)', value: (r) => r.sans, money: true, width: 22 },
  { key: 'fee', label: 'Total frais', value: (r) => r.feesCash + r.feesMvola, money: true },
  { key: 'cash', label: 'Frais en espèces (gardés par le livreur)', value: (r) => r.feesCash, money: true, width: 22 },
  { key: 'mvola', label: 'Frais MVola / Orange Money (payés par la caisse)', value: (r) => r.feesMvola, money: true, width: 26 },
  { key: 'ret', label: 'Retours', value: (r) => r.returns, num: true },
];
const recapRows = (s: Synth): RecapRow[] => [...s.couriers, { ...s.couriers[0], id: '_t', name: 'TOTAL', count: s.deliv.count, sans: s.deliv.sans, feesCash: s.feesCash, feesMvola: s.feesMvola, returns: s.deliv.returns }];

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

  // Lecteur de code-barres USB = clavier très rapide. On écoute toute la page (pas besoin de cliquer dans la case),
  // et on valide sur Entrée, sur Tab, ou tout seul après une courte pause (lecteurs réglés sans touche de fin).
  const scanRef = useRef(scan); scanRef.current = scan;
  useEffect(() => {
    let timer = 0, lastAt = 0, fast = 0;
    const flush = () => { const v = buf.current; buf.current = ''; fast = 0; setCode(''); if (v.trim()) scanRef.current(v); };
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const mine = t === input.current;
      if (!mine && t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Enter' || (e.key === 'Tab' && buf.current)) { e.preventDefault(); clearTimeout(timer); flush(); return; }
      if (e.key === 'Backspace') { if (mine) { e.preventDefault(); buf.current = buf.current.slice(0, -1); setCode(buf.current); } return; }
      const ch = keyChar(e);
      if (!ch) return;
      e.preventDefault();
      const now = Date.now();
      if (now - lastAt < 60) fast++; else if (buf.current) fast = 0;
      lastAt = now;
      buf.current += ch; setCode(buf.current);
      clearTimeout(timer);
      // Saisie très rapide (lecteur) : validée toute seule après 250 ms sans nouvelle touche.
      timer = window.setTimeout(() => { if (fast >= 3 && buf.current.length >= 4) flush(); }, 250);
    };
    window.addEventListener('keydown', onKey, true);
    return () => { window.removeEventListener('keydown', onKey, true); clearTimeout(timer); };
  }, []);

  const synth = useMemo(() => daySynthesis(day, new Set(rows.map((o) => o.id))), [rows, day]);
  const tot = (f: (o: Order) => number) => rows.reduce((s, o) => s + f(o), 0);
  const display = (c: Col<Order>, o: Order) => (c.money ? fmtAr(c.value(o) as number) : c.value(o));

  return (
    <section className="card">
      <div className="card-pad stack-s">
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h2 style={{ margin: 0 }}>Livraisons scannées</h2>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <input type="date" aria-label="Jour" value={day} max={today} onChange={(e) => setDay(e.target.value || today)} />
            <Button variant="ghost" icon="download" disabled={!rows.length} onClick={() => exportTables(`Livraisons ${day}.xlsx`, [{ name: 'Livraisons', cols: COLS, rows: [...rows].reverse() }, { name: 'Récap livreurs', cols: RECAP_COLS, rows: recapRows(synth) }])}>Exporter Excel</Button>
          </div>
        </div>
        <p className="small muted" style={{ margin: 0 }}>Scannez le QR code ou le code-barres du ticket livraison avec le lecteur, cette page ouverte : la commande s’ajoute à la liste du jour.</p>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div className="field" style={{ flex: '1 1 260px', margin: 0 }}>
            <input ref={input} autoFocus aria-label="Code scanné" placeholder="Scanner le ticket livraison (ou taper le n° + Entrée)…" value={code}
              onChange={() => {}} />
          </div>
          {canScanCamera() && <Button variant="ghost" icon="eye" onClick={() => setCam(true)}>Caméra</Button>}
        </div>
        {last && <div className={`notice ${last.ok ? 'notice-ok' : 'notice-danger'}`}><span>{last.text}</span></div>}
      </div>
      {rows.length > 0 && <div className="card-pad" style={{ paddingTop: 0 }}><FeeBoard compact s={synth} /></div>}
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
