import { sheetLayout } from '../lib/sheetLayout';
// Livraisons scannées : chaque ticket livraison porte un QR code (numéro de commande).
// On le scanne au moment où le colis sort : la commande s'ajoute à la liste du jour, exportable en Excel.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { audit, currentUser } from '../lib/auth';
import { all, get, save, useTable } from '../lib/db';
import { fmtAr } from '../lib/catalog';
import { ORDER_STATUS, PAY_METHODS, fmtPhone, orderTotal, type Courier, type Order, type Zone } from '../lib/orders';
import { itemName } from '../lib/print/doc';
import { Badge, Button, IconButton, toast } from '../ui/kit';
import { Icon } from '../ui/icons';
import { ScanModal, canScanCamera } from '../ui/scan';
import { exportTables, tablesBlob, type Col } from '../ui/table';
import { downloadBlob } from '../lib/xlsx';
import { DEFAULT_COMPANY, useCompany, type Company } from '../lib/settings';
import { useCan } from '../lib/auth';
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
type RecapRow = Synth['couriers'][number] & { fullFee?: number };
/** Scan du jour : total frais de chaque livreur = frais de toutes ses commandes scannées, sauf les annulées.
 *  Ne change pas quand le livreur est réglé. Frais en espèces = total frais − frais MVola / Orange Money.
 *  Le Récap livraison garde son propre calcul. */
export function scanFees(rows: Order[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const o of rows) {
    if (o.status === 'cancelled') continue;
    const id = o.courierId || '';
    m.set(id, (m.get(id) || 0) + fee(o)); m.set('_total', (m.get('_total') || 0) + fee(o));
  }
  return m;
}
/** Mêmes colonnes que « Récap livraison » (pour l'export Excel). */
const RECAP_COLS: Col<RecapRow>[] = [
  { key: 'name', label: 'Livreur', value: (r) => r.name, width: 18 },
  { key: 'n', label: 'Colis', value: (r) => r.count, num: true },
  { key: 'value', label: 'Total commandes (sans frais)', value: (r) => r.sans, money: true, width: 22 },
  { key: 'fee', label: 'Total frais', value: (r) => r.fullFee ?? r.feesCash + r.feesMvola, money: true },
  { key: 'cash', label: 'Frais en espèces (gardés par le livreur)', value: (r) => (r.fullFee != null ? Math.max(0, r.fullFee - r.feesMvola) : r.feesCash), money: true, width: 22 },
  { key: 'mvola', label: 'Frais MVola / Orange Money (payés par la caisse)', value: (r) => r.feesMvola, money: true, width: 26 },
  { key: 'ret', label: 'Retours', value: (r) => r.returns, num: true },
];
const recapRows = (s: Synth, rows: Order[]): RecapRow[] => { const f = scanFees(rows); return [...s.couriers.map((c) => ({ ...c, fullFee: f.get(c.id) || 0 })), { ...s.couriers[0], id: '_t', name: 'TOTAL', count: s.deliv.count, sans: s.deliv.sans, feesCash: s.feesCash, feesMvola: s.feesMvola, returns: s.deliv.returns, fullFee: f.get('_total') || 0 }]; };

// ---------- Cahier de livraison (Google Sheets) : copie exacte de la liste du jour ----------
const sheetUrl = () => ({ ...DEFAULT_COMPANY, ...(get<Company>('settings', 'company') ?? {}) }).deliverySheetUrl?.trim() || '';
const dayRows = (day: string) => all<Order>('orders').filter((o) => o.scannedOutAt && ymdOf(o.scannedOutAt) === day).sort((a, b) => b.scannedOutAt!.localeCompare(a.scannedOutAt!)); // même ordre qu'à l'écran
/** Tableau du jour exactement comme à l'écran : mêmes colonnes, même ordre, ligne Total, puis le récap par livreur. */
export function sheetTable(day: string): (string | number)[][] {
  const rows = dayRows(day);
  const out: (string | number)[][] = [COLS.map((c) => c.label + (c.money ? ' (Ar)' : ''))];
  for (const o of rows) out.push(COLS.map((c) => c.value(o)));
  out.push(COLS.map((c, i) => (i === 0 ? `Total (${rows.length})` : c.key === 'valeur' ? rows.reduce((t, o) => t + value(o), 0) : c.key === 'frais' ? rows.reduce((t, o) => t + fee(o), 0) : '')));
  out.push(COLS.map(() => ''));
  const s = daySynthesis(day, new Set(rows.map((o) => o.id)));
  out.push(RECAP_COLS.map((c) => c.label + (c.money ? ' (Ar)' : '')).concat(Array(Math.max(0, COLS.length - RECAP_COLS.length)).fill('')));
  for (const r of (rows.length ? recapRows(s, rows) : [])) out.push(RECAP_COLS.map((c) => c.value(r)).concat(Array(Math.max(0, COLS.length - RECAP_COLS.length)).fill('')));
  return out;
}
/** Remplace l'onglet du jour dans le cahier par la liste à jour. */
export async function pushDayToSheet(day: string) {
  const url = sheetUrl();
  if (!url) return;
  const [y, m, d] = day.split('-');
  await fetch(url, { method: 'POST', mode: 'no-cors', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify((() => { const rows = sheetTable(day); return { sheet: `Livraisons ${d}-${m}-${y}`, rows, ...sheetLayout(day, rows) }; })()) });
}
/** Tant que l'application est ouverte : toute modification de la liste du jour est recopiée dans le cahier (quelques secondes après). */
export function useSheetMirror(enabled: boolean) {
  const orders = useTable<Order>('orders');
  useTable('settings');
  const url = enabled ? sheetUrl() : '';
  const last = useRef('');
  const sig = useMemo(() => (url ? JSON.stringify(sheetTable(todayYmdLocal())) : ''), [orders, url]);
  useEffect(() => {
    if (!url || !sig || sig === last.current) return;
    const t = window.setTimeout(() => { pushDayToSheet(todayYmdLocal()).then(() => { last.current = sig; }).catch(() => {}); }, 4000);
    return () => clearTimeout(t);
  }, [sig, url]);
}

// ---------- Scans en attente : code scanné alors que la commande n'est pas encore arrivée sur cet appareil
// (pas de connexion, commande créée ailleurs à l'instant). Gardé ici et ajouté tout seul dès que la commande arrive,
// à l'heure du scan.
export interface PendingScan { code: string; at: string; by?: string }
const PENDING_KEY = 'tsena.scan.pending';
const pendingSubs = new Set<() => void>();
let pendingCache: PendingScan[] | null = null;
export function pendingScans(): PendingScan[] {
  if (!pendingCache) { try { pendingCache = JSON.parse(localStorage.getItem(PENDING_KEY) || '[]'); } catch { pendingCache = []; } }
  return pendingCache!;
}
function setPending(list: PendingScan[]) {
  pendingCache = list;
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(list)); } catch { /* */ }
  pendingSubs.forEach((f) => f());
}
export function usePendingScans() {
  return useSyncExternalStore((cb) => { pendingSubs.add(cb); return () => pendingSubs.delete(cb); }, pendingScans);
}
export const removePendingScan = (code: string) => setPending(pendingScans().filter((x) => x.code !== code));
const looksLikeOrder = (t: string) => /commandes\//.test(t) || /^C[A-Z]{0,3}\d{3,}$/.test(norm(t));
/** Ajoute les scans en attente dont la commande est maintenant arrivée (gardés 3 jours au plus). */
export async function flushPendingScans() {
  const list = pendingScans(); if (!list.length) return;
  const orders = all<Order>('orders');
  const limit = new Date(Date.now() - 3 * 86400000).toISOString();
  const keep: PendingScan[] = [];
  for (const x of list) {
    const o = findScannedOrder(x.code, orders);
    if (!o) { if (x.at >= limit) keep.push(x); continue; }
    if (o.status === 'cancelled') continue;
    if (!o.scannedOutAt || ymdOf(o.scannedOutAt) < ymdOf(x.at)) {
      await save('orders', { id: o.id, scannedOutAt: x.at, scannedOutBy: x.by });
      await audit('Livraison scannée', `${o.number} · ${o.name || ''} (scan en attente, ajouté à l'arrivée de la commande)`);
    }
  }
  if (keep.length !== list.length) setPending(keep);
}
/** Tant que l'application est ouverte : les scans en attente sont ajoutés dès que leur commande arrive. */
export function usePendingScanFlush(enabled: boolean) {
  const orders = useTable<Order>('orders');
  const pending = usePendingScans();
  useEffect(() => { if (enabled && pending.length) void flushPendingScans().catch(() => {}); }, [enabled, orders, pending.length]);
}

export interface ScanResult { ok: boolean; text: string }
/** Ajoute la commande du ticket scanné à la liste des livraisons du jour. */
export async function scanDelivery(raw: string): Promise<ScanResult> {
  const t = raw.trim();
  const today = todayYmdLocal();
  const o = findScannedOrder(t, all<Order>('orders'));
  if (!o) {
    if (!looksLikeOrder(t)) return { ok: false, text: `Code inconnu : ${t.length > 30 ? '…' + t.slice(-20) : t}` };
    const code = /commandes\//.test(t) ? t : t.toUpperCase();
    if (!pendingScans().some((x) => x.code === code)) setPending([...pendingScans(), { code, at: new Date().toISOString(), by: currentUser()?.fullName }]);
    return { ok: true, text: `${code} pas encore arrivée sur cet appareil : gardée en attente, elle s’ajoutera toute seule dès qu’elle arrive` };
  }
  if (o.status === 'cancelled') return { ok: false, text: `${o.number} est annulée : pas ajoutée` };
  if (o.scannedOutAt && ymdOf(o.scannedOutAt) === today) return { ok: true, text: `${o.number} déjà dans la liste (${o.name || 'client'})` };
  await save('orders', { id: o.id, scannedOutAt: new Date().toISOString(), scannedOutBy: currentUser()?.fullName });
  await audit('Livraison scannée', `${o.number} · ${o.name || ''}`);
  return { ok: true, text: `${o.number} ajoutée aux livraisons du jour : ${o.name || 'client'}` };
}


// ---------- Lecteur en mode « USB Virtual COM Port » (Web Serial, Chrome sur ordinateur) ----------
// Dans ce mode le lecteur n'écrit plus dans la fenêtre au premier plan : c'est TSENA qui reçoit le code,
// même quand on travaille dans une autre fenêtre (Excel, mail…), tant que TSENA reste ouvert dans Chrome.
export type SerialState = 'none' | 'off' | 'on' | 'err';
const serialApi = (): any => (typeof navigator !== 'undefined' ? (navigator as any).serial : undefined);
let serialState: SerialState = serialApi() ? 'off' : 'none';
let serialBusy = false;
const setSerial = (st: SerialState) => { serialState = st; window.dispatchEvent(new CustomEvent('tsena:serial', { detail: st })); };
export const getSerialState = () => serialState;
async function onSerialCode(code: string) {
  const r = await scanDelivery(code);
  window.dispatchEvent(new CustomEvent('tsena:scan', { detail: r }));
  toast(r.text, r.ok ? 'ok' : 'error');
}
async function readSerial(port: any) {
  if (serialBusy || !port) return;
  serialBusy = true;
  let buf = '', timer = 0;
  const flush = () => { const v = buf.trim(); buf = ''; if (v) void onSerialCode(v); };
  try {
    if (!port.readable) await port.open({ baudRate: 9600 });
    setSerial('on');
    const dec = new TextDecoder();
    while (port.readable) {
      const reader = port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.search(/[\r\n]/)) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) void onSerialCode(line.trim()); }
          clearTimeout(timer); timer = window.setTimeout(flush, 200); // lecteur sans retour à la ligne
        }
      } finally { reader.releaseLock(); }
    }
    setSerial('off');
  } catch {
    setSerial('err');
  } finally { serialBusy = false; }
}
/** Bouton « Connecter le lecteur » : Chrome demande une seule fois quel appareil utiliser, ensuite c'est automatique. */
// Le lecteur choisi est mémorisé (fabricant + modèle USB) : une imprimante ou un autre appareil USB branché à côté
// n'est jamais pris pour le lecteur.
const SCANNER_KEY = 'tsena.scanner.port';
let scannerPort: any = null;
const portId = (p: any) => { try { const i = p?.getInfo?.() || {}; return i.usbVendorId != null ? `${i.usbVendorId}:${i.usbProductId}` : ''; } catch { return ''; } };
const savedId = () => { try { return localStorage.getItem(SCANNER_KEY) || ''; } catch { return ''; } };
const isScanner = (p: any) => !!p && (p === scannerPort || (!!savedId() && portId(p) === savedId()));
function rememberScanner(p: any) { scannerPort = p; const id = portId(p); if (id) { try { localStorage.setItem(SCANNER_KEY, id); } catch { /* */ } } }
export async function connectSerialScanner() {
  const api = serialApi(); if (!api) return;
  const port = await api.requestPort();
  if (scannerPort && scannerPort !== port) { try { await scannerPort.close(); } catch { /* */ } }
  rememberScanner(port);
  await readSerial(port);
}
function useSerialScanner(enabled: boolean) {
  useEffect(() => {
    const api = serialApi();
    if (!enabled || !api) return;
    api.getPorts().then((ps: any[]) => {
      const p = ps.find(isScanner); // jamais un autre port (ex. imprimante) : seulement le lecteur choisi ici
      if (p) { rememberScanner(p); void readSerial(p); }
    }).catch(() => {});
    const onConnect = (e: any) => { const p = e.port || e.target; if (isScanner(p)) { rememberScanner(p); void readSerial(p); } };
    const onDisconnect = (e: any) => { const p = e.port || e.target; if (isScanner(p)) setSerial('off'); };
    api.addEventListener('connect', onConnect); api.addEventListener('disconnect', onDisconnect);
    return () => { api.removeEventListener('connect', onConnect); api.removeEventListener('disconnect', onDisconnect); };
  }, [enabled]);
}

const SCAN_INPUT = 'delivery-scan-input';
const TEXT_INPUTS = new Set(['text', 'search', 'number', 'tel', 'email', 'password', 'url']);
/**
 * Lecteur de code-barres USB = clavier très rapide. Écouté dans toute l'application (pas besoin d'ouvrir une page ni de
 * cliquer dans une case) : un ticket livraison scanné s'ajoute tout seul aux « Livraisons scannées » du jour.
 * Validation sur Entrée, Tab, ou après une courte pause. Ignoré quand on écrit dans une autre case (ex. caisse).
 */
export function useDeliveryScanner(enabled: boolean) {
  useSerialScanner(enabled);
  useEffect(() => {
    if (!enabled) return;
    let buf = '', timer = 0, lastAt = 0, fast = 0;
    const show = (v: string) => window.dispatchEvent(new CustomEvent('tsena:scan-buf', { detail: v }));
    const flush = async (manual: boolean) => {
      const v = buf; buf = ''; fast = 0; show('');
      if (!v.trim()) return;
      // Hors de la case de scan : seulement un vrai code de ticket (C-xxxx), connu ou non (non connu : mis en attente).
      if (!manual && !findScannedOrder(v, all<Order>('orders')) && !/^[A-Z]{1,3}-[A-Z0-9]{3,}$/i.test(v.trim())) return;
      const r = await scanDelivery(v);
      window.dispatchEvent(new CustomEvent('tsena:scan', { detail: r }));
      toast(r.text, r.ok ? 'ok' : 'error');
    };
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const mine = !!t && t.id === SCAN_INPUT;
      // On laisse tranquille seulement les cases où l'on écrit du texte (caisse, recherche…). Une case date, une liste,
      // un bouton ou une case à cocher sélectionnés n'empêchent plus le scan.
      if (!mine && t && (t.tagName === 'TEXTAREA' || t.isContentEditable || (t.tagName === 'INPUT' && TEXT_INPUTS.has(((t as HTMLInputElement).type || 'text').toLowerCase())))) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const now = Date.now();
      if (e.key === 'Enter' || (e.key === 'Tab' && buf)) {
        if (!buf) return;
        const quick = fast >= 3 || mine;
        if (quick) { e.preventDefault(); clearTimeout(timer); void flush(mine); }
        else { buf = ''; fast = 0; }
        return;
      }
      if (e.key === 'Backspace') { if (mine) { e.preventDefault(); buf = buf.slice(0, -1); show(buf); } return; }
      const ch = keyChar(e);
      if (!ch) return;
      if (now - lastAt > 300 && !mine) { buf = ''; fast = 0; }   // frappe isolée : on recommence
      if (now - lastAt < 60) fast++;
      lastAt = now;
      buf += ch;
      if (mine) { e.preventDefault(); show(buf); }
      clearTimeout(timer);
      timer = window.setTimeout(() => { if (fast >= 3 && buf.length >= 4) void flush(mine); else if (!mine) { buf = ''; fast = 0; } }, 250);
    };
    window.addEventListener('keydown', onKey, true);
    return () => { window.removeEventListener('keydown', onKey, true); clearTimeout(timer); };
  }, [enabled]);
}

export function ScanTab() {
  const orders = useTable<Order>('orders');
  const [day, setDay] = useState(todayYmdLocal());
  const [code, setCode] = useState('');
  const [cam, setCam] = useState(false);
  const [last, setLast] = useState<{ ok: boolean; text: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const today = todayYmdLocal();
  const company = useCompany();
  const can = useCan();
  const url = company.deliverySheetUrl?.trim() || '';
  const [cfg, setCfg] = useState(false);
  const [urlDraft, setUrlDraft] = useState('');
  const [serial, setSerialUi] = useState<SerialState>(getSerialState());
  useEffect(() => { const on = (e: Event) => setSerialUi((e as CustomEvent<SerialState>).detail); window.addEventListener('tsena:serial', on); return () => window.removeEventListener('tsena:serial', on); }, []);

  const pending = usePendingScans();
  const rows = useMemo(() => orders.filter((o) => o.scannedOutAt && ymdOf(o.scannedOutAt) === day)
    .sort((a, b) => b.scannedOutAt!.localeCompare(a.scannedOutAt!)), [orders, day]);

  const scan = async (raw: string) => { const r = await scanDelivery(raw); setLast(r); if (!r.ok) toast(r.text, 'error'); if (day !== today) setDay(today); };
  useEffect(() => {
    const onRes = (e: Event) => { setLast((e as CustomEvent<ScanResult>).detail); setDay(todayYmdLocal()); };
    const onBuf = (e: Event) => setCode((e as CustomEvent<string>).detail);
    window.addEventListener('tsena:scan', onRes); window.addEventListener('tsena:scan-buf', onBuf);
    return () => { window.removeEventListener('tsena:scan', onRes); window.removeEventListener('tsena:scan-buf', onBuf); };
  }, []);

  const unscan = async (o: Order) => {
    await save('orders', { id: o.id, scannedOutAt: null as any, scannedOutBy: null as any });
    await audit('Livraison scannée retirée', o.number);
    toast(`${o.number} retirée de la liste`);
  };

  const synth = useMemo(() => daySynthesis(day, new Set(rows.map((o) => o.id))), [rows, day]);
  const sheets = () => [{ name: 'Livraisons', cols: COLS, rows: [...rows].reverse() }, { name: 'Récap livreurs', cols: RECAP_COLS, rows: recapRows(synth, rows) }];
  // Envoi par mail : fenêtre « Partager » de l'appareil (Mail, Gmail…) avec le fichier joint ;
  // sinon le fichier est téléchargé et un e-mail s'ouvre, il reste à joindre le fichier.
  const share = async () => {
    const name = `Livraisons ${day}.xlsx`;
    const blob = await tablesBlob(sheets());
    const file = new File([blob], name, { type: blob.type || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const title = `Livraisons du ${new Date(day + 'T12:00:00').toLocaleDateString('fr-FR')} — ${company.name}`;
    const text = `${title} : ${rows.length} livraison(s).`;
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title, text }); return; } catch (e: any) { if (e?.name === 'AbortError') return; }
    }
    downloadBlob(blob, name);
    toast('Fichier téléchargé : joignez-le à l’e-mail qui s’ouvre');
    location.href = `mailto:${company.bossEmail || ''}?subject=${encodeURIComponent(title)}&body=${encodeURIComponent(text + '\n\nFichier joint : ' + name)}`;
  };
  const tot = (f: (o: Order) => number) => rows.reduce((s, o) => s + f(o), 0);
  const display = (c: Col<Order>, o: Order) => (c.money ? fmtAr(c.value(o) as number) : c.value(o));

  return (
    <section className="card">
      <div className="card-pad stack-s">
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h2 style={{ margin: 0 }}>Livraisons scannées</h2>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <input type="date" aria-label="Jour" value={day} max={today} onChange={(e) => setDay(e.target.value || today)} />
            <Button variant="ghost" icon="download" disabled={!rows.length} onClick={() => exportTables(`Livraisons ${day}.xlsx`, sheets())}>Exporter Excel</Button>
            <Button variant="ghost" icon="send" disabled={!rows.length} onClick={share}>Envoyer par mail</Button>
          </div>
        </div>
        {pending.length > 0 && (
          <div className="notice"><Icon name="alert" /><span>
            <strong>En attente ({pending.length})</strong> : scannées mais pas encore arrivées sur cet appareil (connexion). Elles s’ajouteront toutes seules à la liste, à l’heure du scan.
            <span className="row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 4 }}>{pending.map((x) => <span key={x.code} className="row" style={{ gap: 2 }}><Badge tone="warn">{x.code.length > 20 ? '…' + x.code.slice(-12) : x.code} · {new Date(x.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</Badge><IconButton icon="x" label={`Retirer ${x.code}`} onClick={() => removePendingScan(x.code)} /></span>)}</span>
          </span></div>
        )}
        {(url || can('users.manage')) && (
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="small">{url ? <>Cahier Google Sheets : <strong>relié</strong>, la liste du jour y est recopiée à chaque changement (onglet « Livraisons {day.split('-').reverse().join('-')} »).</> : <>Cahier Google Sheets : <strong>pas encore relié</strong>.</>}</span>
            {url && <Button variant="quiet" className="btn-sm" onClick={async () => { try { await pushDayToSheet(day); toast('Cahier mis à jour'); } catch (e: any) { toast(`Cahier : ${e.message}`, 'error'); } }}>Mettre à jour le cahier</Button>}
            {can('users.manage') && <Button variant="quiet" className="btn-sm" onClick={() => { setUrlDraft(url); setCfg(!cfg); }}>{url ? 'Changer le lien' : 'Relier le cahier'}</Button>}
          </div>
        )}
        {cfg && (
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <div className="field" style={{ flex: '1 1 320px', margin: 0 }}><input aria-label="Lien du cahier" placeholder="https://script.google.com/macros/s/…/exec" value={urlDraft} onChange={(e) => setUrlDraft(e.target.value)} /></div>
            <Button onClick={async () => { const u = urlDraft.trim(); if (u && !/^https:\/\/script\.google\.com\//.test(u)) { toast('Le lien doit commencer par https://script.google.com/', 'error'); return; } await save('settings', { id: 'company', deliverySheetUrl: u }); await audit('Cahier de livraison relié', u ? 'lien enregistré' : 'lien retiré'); toast(u ? 'Cahier relié' : 'Cahier détaché'); setCfg(false); }}>Enregistrer</Button>
          </div>
        )}
        {serial !== 'none' && (
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="small">Lecteur en mode USB COM : {serial === 'on' ? <><strong>connecté</strong>, les scans arrivent ici même si une autre fenêtre est ouverte devant.</> : serial === 'err' ? <strong>erreur de connexion</strong> : <strong>pas connecté</strong>}</span>
            {serial !== 'on' && <Button variant="quiet" className="btn-sm" onClick={() => connectSerialScanner().catch(() => {})}>Connecter le lecteur</Button>}
          </div>
        )}
        <p className="small muted" style={{ margin: 0 }}>Scannez le QR code ou le code-barres du ticket livraison avec le lecteur, depuis n’importe quelle page de l’application : la commande s’ajoute toute seule à la liste du jour.</p>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div className="field" style={{ flex: '1 1 260px', margin: 0 }}>
            <input ref={input} id={SCAN_INPUT} autoFocus aria-label="Code scanné" placeholder="Scanner le ticket livraison (ou taper le n° + Entrée)…" value={code}
              onChange={() => {}} />
          </div>
          {canScanCamera() && <Button variant="ghost" icon="eye" onClick={() => setCam(true)}>Caméra</Button>}
        </div>
        {last && <div className={`notice ${last.ok ? 'notice-ok' : 'notice-danger'}`}><span>{last.text}</span></div>}
      </div>
      {rows.length > 0 && <div className="card-pad" style={{ paddingTop: 0 }}><FeeBoard compact s={synth} fees={scanFees(rows)} /></div>}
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
