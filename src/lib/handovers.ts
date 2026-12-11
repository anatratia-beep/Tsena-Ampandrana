// Versements des vendeurs au responsable (chaque soir).
//
// Chaque vendeur gère sa page : il vend sur place, reçoit l'argent de ses colis quand le livreur revient, et paie
// parfois une petite dépense (taxi, emballage…). Le soir, il remet l'argent au responsable.
// Pour chaque vendeur et chaque jour :
// - ventes par page (même règle que les récapitulatifs : livraisons comptées le jour du départ, retours déduits) ;
// - argent encaissé ce jour-là sur ses commandes, par moyen : espèces, MVola, Orange Money, Airtel Money ;
// - frais de livraison gardés par les livreurs (déjà retirés de l'argent qu'ils rapportent) ;
// - dépenses qu'il a payées avec la caisse ;
// - TOTAL À PAYER = espèces − frais gardés par les livreurs (les dépenses sont débitées de la caisse de la boutique).
//   Le mobile money arrive sur les numéros de la boutique : il est affiché pour contrôle, mais pas à remettre.
// Le responsable saisit le montant réellement reçu et valide : le versement est tracé (montant, écart, qui, quand).
import { all, get, getMeta, save, type BaseRecord } from './db';
import { audit, currentUser, roleOf, type User } from './auth';
import { salesLedger } from './analytics';
import { rootOf, variantPage } from './scope';
import { addDays, dayOf, type CashMove } from './money';
import { isStaffBuy, courierSplit, exchangeBalance, isPickupZone, isWalkIn, orderTotal, unpaidOf, type Order, type PayMethod } from './orders';
import type { Category } from './catalog';
import { COURIER_ROLE, SUPERADMIN_ROLE } from './permissions';
import { firstPayDay } from './situation';

export interface Handover extends BaseRecord {
  userId: string; userName: string; date: string;
  sales: number; perPage: { pageId: string; name: string; sales: number }[];
  cash: number; mvola: number; orange: number; airtel: number;
  fees: number; expenses: number;
  expected: number;        // total à payer calculé au moment de la validation
  amount: number;          // montant réellement remis au responsable
  gap: number;             // amount − expected
  note?: string;
  byId?: string; byName?: string; at: string; device?: string;
  status: 'received' | 'cancelled';
  cancelledBy?: string; cancelledAt?: string; cancelReason?: string;
  /** Écart en moins remboursé ensuite par le vendeur (impayé vendeur réglé). */
  repaid?: number; repayments?: { at: string; amount: number; byName?: string }[];
}

export const handoverId = (userId: string, date: string) => `ho_${userId}_${date}`;
export const handoverOf = (userId: string, date: string) => get<Handover>('handovers', handoverId(userId, date));

/** Commande saisie par ce vendeur. */
export const isMine = (o: Pick<Order, 'createdBy' | 'createdByName'>, u: Pick<User, 'id' | 'fullName'>) => o.createdBy === u.id || (!o.createdBy && !!o.createdByName && o.createdByName === u.fullName);

export interface SellerDay {
  user: User; date: string;
  pages: { pageId: string; name: string; sales: number }[];
  sales: number; orders: number;
  pay: Record<PayMethod, number>;          // encaissé ce jour-là, tous moyens
  shopCash: number; courierCash: number;   // détail des espèces : sur place / rapportées par les livreurs
  fees: number;                            // frais de livraison gardés par les livreurs
  expenses: number; expenseMoves: CashMove[];
  toPay: number;                           // espèces − frais (dépenses : caisse de la boutique)
  mobile: number;                          // MVola + Orange + Airtel (sur les numéros de la boutique)
  outParcels: number;                      // colis encore chez les livreurs
  /** Espèces encaissées ce jour-là pour des ventes des jours précédents (« reste d'hier »). */
  cashOld: number;
  /** Détail des espèces du jour venant de ventes des jours précédents (avant frais livreurs) : 1er paiement du reste
   *  (jour de travail suivant la vente) et 2ème paiement (après). Espèces des ventes du jour = pay.cash − cash1 − cash2. */
  cash1: number; cash2: number;
  /** Frais gardés par les livreurs sur ces restes (1er / 2ème paiement), déjà compris dans `fees`. */
  fee1: number; fee2: number;
  /** Frais livreurs payés par le client en MVola / Orange Money (à la boutique) : la boutique les doit au livreur. Affichage. */
  feeMobile: number;
  /** Même chose, par moyen : frais livreurs reçus sur le téléphone MVola / Orange Money / Airtel Money. */
  feeBy: { mvola: number; orange: number; airtel: number };
  /** MVola / Orange / Airtel reçus ce jour-là pour des ventes des jours précédents (règlements), sans les frais livreurs :
   *  pas dans les colonnes MVola / Orange du versement (ventes du jour seulement), seulement en détail. */
  mobOld: MobOld[];
  /** MVola / Orange / Airtel des ventes de ce jour notés un jour suivant (le client a payé, la saisie est venue plus tard) :
   *  comptés dans les colonnes MVola / Orange du jour de la vente. `day` = jour où le paiement a été noté. */
  mobLate: MobOld[];
  /** Détail des espèces des 1er / 2ème paiements du reste (commande, client, jour de vente, montant sans frais livreur). Affichage. */
  cashOldItems?: CashOld[];
  /** Ventes pas encore encaissées (à ce jour) : colis en livraison, argent chez le livreur, client qui doit encore. */
  pending: PendingSale[];
  handover?: Handover;
}
export interface CashOld { orderId: string; number: string; client: string; day: string; step: 1 | 2; amount: number; by: 'boutique' | 'livreur' }
export interface MobOld { orderId: string; number: string; page: string; day: string; method: 'mvola' | 'orange' | 'airtel'; amount: number }
export interface PendingSale { o: Order; day: string; amount: number; why: 'out' | 'courier' | 'client' }
/** Jour de la vente : départ avec le livreur, ou date de la vente sur place. */
export const saleDay = (o: Order) => dayOf((isWalkIn(o) || !o.dispatchedAt ? o.createdAt : o.dispatchedAt) || o.createdAt);


/**
 * Frais de livraison compris dans l'argent : le versement ne compte que les articles, jamais les frais du livreur.
 * - feeInCourierCash : frais compris dans les espèces encaissées par le livreur (qu'il les garde, qu'ils soient payés à part,
 *   différés ou pour la caisse frais d'un livreur salarié) ;
 * - feeInShopPay : part des frais dus au livreur comprise dans un paiement reçu au magasin (espèces, MVola, Orange…),
 *   comptée le jour de ce paiement.
 */
function feeInCourierCash(o: Order) {
  if (!o.courierId || isPickupZone(o.zoneId)) return 0;
  const sp = courierSplit(o), charged = sp.fee + sp.shopFee;
  if (!(charged > 0)) return 0;
  if (!sp.shopFee) return sp.feeKept;
  // Livreur salarié (frais pour la caisse frais) : même règle, le client paie d'abord les articles, puis les frais.
  const shopPaid = (o.payments || []).filter((p) => p.receivedBy === 'shop').reduce((t, p) => t + p.amount, 0);
  const itemsDue = Math.max(0, (o.kind === 'exchange' ? exchangeBalance(o) : orderTotal(o)) - charged);
  return Math.min(sp.clientPays, Math.max(0, charged - Math.max(0, shopPaid - itemsDue)));
}
/** Part des frais gardés par le livreur comprise dans `amount` encaissé par lui (espèces ou Mobile Money noté « livreur »). */
function feeOfCourierPay(o: Order, amount: number) {
  const all = (o.payments || []).filter((p) => p.receivedBy === 'courier').reduce((t, p) => t + p.amount, 0);
  return all > 0 ? (feeInCourierCash(o) * amount) / all : 0;
}
function feeInShopPay(o: Order, amount: number) {
  if (isPickupZone(o.zoneId)) return 0;
  const shop = (o.payments || []).filter((p) => p.receivedBy === 'shop').reduce((t, p) => t + p.amount, 0);
  if (!(shop > 0)) return 0;
  // Frais compris dans les paiements reçus au magasin : le client paie d'abord les articles, le surplus est des frais.
  // Utilisé quand les frais ne sont pas « dus au livreur » : livreur salarié (frais pour la caisse frais) ou commande
  // sans livreur / pas encore partie avec des frais facturés.
  const inShop = (charged: number) => { if (!(charged > 0)) return 0; const itemsDue = Math.max(0, (o.kind === 'exchange' ? exchangeBalance(o) : orderTotal(o)) - charged); return Math.min(charged, Math.max(0, shop - itemsDue)); };
  if (!o.courierId || !o.dispatchedAt) {
    const closed = ['delivered', 'partial', 'refused'].includes(o.status);
    return (inShop(closed ? (o.feeCharged ?? o.deliveryFee ?? 0) : (o.deliveryFee || 0)) * amount) / shop;
  }
  const sp = courierSplit(o);
  return ((Math.max(0, sp.feeOwed) + inShop(sp.shopFee)) * amount) / shop;
}

const pageLabel = (id: string) => (id === '_' ? 'Sans page' : get<Category>('categories', id)?.name ?? 'Page supprimée');

/** Feuille du jour d'un vendeur. */
export function sellerDay(u: User, date: string): SellerDay {
  const pages = new Map<string, number>(); const seen = new Set<string>();
  let sales = 0;
  for (const l of salesLedger(date, date)) {
    if (!isMine(l.order, u)) continue;
    const p = rootOf(l.categoryId) || '_';
    pages.set(p, (pages.get(p) ?? 0) + l.amount); sales += l.amount;
    if (l.kind === 'sale') seen.add(l.order.id);
  }
  const pay: Record<PayMethod, number> = { cash: 0, mvola: 0, orange: 0, airtel: 0, card: 0 };
  let shopCash = 0, courierCash = 0, fees = 0, outParcels = 0, cashOld = 0, cash1 = 0, cash2 = 0, fee1 = 0, fee2 = 0;
  const feeBy = { mvola: 0, orange: 0, airtel: 0 };
  const mobOld: MobOld[] = [];
  const mobLate: MobOld[] = [];
  const cashOldItems: CashOld[] = [];
  const pending: PendingSale[] = [];
  for (const o of all<Order>('orders')) {
    if (isStaffBuy(o)) continue; // vente interne (employé, prix d'achat) : hors versement (case « Prix d'achat » du rapport patron)
    if (!isMine(o, u)) continue;
    const old = saleDay(o) < date;
    const oldCash = (n: number) => { if (!old) return; if (date <= firstPayDay(saleDay(o))) cash1 += n; else cash2 += n; };
    const oldFee = (n: number) => { if (!old) return; if (date <= firstPayDay(saleDay(o))) fee1 += n; else fee2 += n; };
    const oldItem = (n: number, by: CashOld['by']) => { if (old && Math.round(n)) cashOldItems.push({ orderId: o.id, number: o.number || '', client: o.name || '', day: saleDay(o), step: date <= firstPayDay(saleDay(o)) ? 1 : 2, amount: n, by }); };
    for (const p of o.payments || []) {
      // Espèces encaissées par le livreur : comptées le jour où il les verse (règlement), pas le jour de la livraison.
      if (p.method === 'cash' && p.receivedBy === 'courier') continue;
      if ((p.method === 'mvola' || p.method === 'orange' || p.method === 'airtel') && o.status !== 'cancelled' && saleDay(o) === date && dayOf(p.at) > date) {
        const f = p.receivedBy === 'courier' ? feeOfCourierPay(o, p.amount) : feeInShopPay(o, p.amount);
        mobLate.push({ orderId: o.id, number: o.number || '', page: pageLabel(o.lines?.[0] ? variantPage(o.lines[0].variantId) || '_' : '_'), day: dayOf(p.at), method: p.method, amount: p.amount - f });
      }
      if (dayOf(p.at) !== date) continue;
      pay[p.method] += p.amount;
      if (p.method === 'cash') { shopCash += p.amount; if (old) cashOld += p.amount; oldCash(p.amount); const f = feeInShopPay(o, p.amount); if (f) { fees += f; if (old) cashOld -= f; oldFee(f); } oldItem(p.amount - f, 'boutique'); }
      else if (p.method === 'mvola' || p.method === 'orange' || p.method === 'airtel') {
        const f = p.receivedBy === 'courier' ? feeOfCourierPay(o, p.amount) : feeInShopPay(o, p.amount); feeBy[p.method] += f;
        if (old) mobOld.push({ orderId: o.id, number: o.number || '', page: pageLabel(o.lines?.[0] ? variantPage(o.lines[0].variantId) || '_' : '_'), day: saleDay(o), method: p.method, amount: p.amount - f });
      }
    }
    if (o.courierSettledAt && dayOf(o.courierSettledAt) === date) {
      const got = (o.payments || []).filter((p) => p.method === 'cash' && p.receivedBy === 'courier').reduce((t, p) => t + p.amount, 0);
      pay.cash += got; courierCash += got; if (old) cashOld += got; oldCash(got);
      // Le livreur garde ses frais sur l'argent encaissé : ce que le vendeur reçoit est diminué d'autant.
      // Frais compris dans ces espèces : jamais dans le versement (gardés, payés à part, différés ou caisse frais).
      { const f = feeOfCourierPay(o, got); fees += f; if (old) cashOld -= f; oldFee(f); oldItem(got - f, 'livreur'); }
    }
    if (o.status === 'out') outParcels++;
    // Ventes pas encore encaissées, jusqu'à ce jour
    if (o.status === 'cancelled' || saleDay(o) > date) continue;
    if (!isWalkIn(o) && !o.dispatchedAt) continue;
    const left = unpaidOf(o); if (left) pending.push({ o, day: saleDay(o), ...left });
  }
  const expenseMoves = all<CashMove>('cashMoves').filter((m) => m.type === 'expense' && m.account === 'cash' && m.userName === u.fullName && dayOf(m.at) === date).sort((a, b) => a.at.localeCompare(b.at));
  const expenses = expenseMoves.reduce((t, m) => t - m.amount, 0);
  const list = [...pages.entries()].map(([pageId, s]) => ({ pageId, name: pageLabel(pageId), sales: s })).sort((a, b) => b.sales - a.sales);
  const h = handoverOf(u.id, date);
  return {
    user: u, date, pages: list, sales, orders: seen.size, pay, shopCash, courierCash, fees, expenses, expenseMoves,
    // Les dépenses sont débitées de la caisse de la boutique, pas du versement du vendeur.
    toPay: pay.cash - fees, mobile: pay.mvola + pay.orange + pay.airtel, outParcels, cashOld, cash1, cash2, fee1, fee2, feeBy, feeMobile: feeBy.mvola + feeBy.orange + feeBy.airtel, mobOld: mobOld.sort((a, b) => a.day.localeCompare(b.day)), mobLate: mobLate.sort((a, b) => a.day.localeCompare(b.day)), cashOldItems: cashOldItems.sort((a, b) => a.day.localeCompare(b.day)),
    pending: pending.sort((a, b) => a.day.localeCompare(b.day) || (a.o.number || '').localeCompare(b.o.number || '')),
    handover: h?.status === 'received' ? h : undefined,
  };
}

const active = (d: SellerDay) => !!(d.sales || d.pay.cash || d.mobile || d.expenses || d.fees || d.handover);

/** Vendeurs concernés : ceux qui vendent (droit « feuille de versement ») et tous ceux qui ont eu une activité ce jour. */
export function sellersOfDay(date: string, includeEmpty = true): SellerDay[] {
  const users = all<User>('users').filter((u) => u.roleId !== SUPERADMIN_ROLE && u.roleId !== COURIER_ROLE);
  const rows = users.map((u) => sellerDay(u, date)).filter((d) => active(d) || (includeEmpty && d.user.active && !!roleOf(d.user)?.permissions.includes('handover.self')));
  return rows.sort((a, b) => Number(!!a.handover) - Number(!!b.handover) || b.toPay - a.toPay || a.user.fullName.localeCompare(b.user.fullName, 'fr'));
}

/** Le responsable valide le versement d'un vendeur pour un jour. Une seule fois par vendeur et par jour. */
export async function receiveHandover(d: SellerDay, amount: number, note?: string) {
  if (!(amount >= 0) || !isFinite(amount)) throw new Error('Montant reçu invalide.');
  const cur = handoverOf(d.user.id, d.date);
  if (cur?.status === 'received') throw new Error(`Déjà reçu le ${new Date(cur.at).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} par ${cur.byName ?? '?'}.`);
  const me = currentUser();
  const gap = amount - d.toPay;
  await save('handovers', {
    id: handoverId(d.user.id, d.date), userId: d.user.id, userName: d.user.fullName, date: d.date,
    sales: d.sales, perPage: d.pages, cash: d.pay.cash, mvola: d.pay.mvola, orange: d.pay.orange, airtel: d.pay.airtel,
    fees: d.fees, expenses: d.expenses, expected: d.toPay, amount, gap, note: note || undefined,
    byId: me?.id, byName: me?.fullName, at: new Date().toISOString(), device: getMeta('deviceName', '') || undefined,
    status: 'received', cancelledBy: undefined, cancelledAt: undefined, cancelReason: undefined, repaid: 0, repayments: [], deleted: false,
  } as Partial<Handover>);
  await audit('Versement vendeur reçu', `${d.user.fullName}, ${d.date} : ${ar(amount)} reçu (à payer ${ar(d.toPay)}${gap ? `, écart ${gap > 0 ? '+' : ''}${ar(gap)}` : ''})`, 'handovers', handoverId(d.user.id, d.date));
}

/** Annule un versement validé par erreur : le vendeur redevient « à recevoir », l'annulation reste tracée. */
export async function cancelHandover(h: Handover, reason: string) {
  const me = currentUser();
  await save('handovers', { id: h.id, status: 'cancelled', cancelledBy: me?.fullName, cancelledAt: new Date().toISOString(), cancelReason: reason });
  await audit('Versement vendeur annulé', `${h.userName}, ${h.date} : ${ar(h.amount)} — ${reason}`, 'handovers', h.id);
}

export const handoverHistory = (userId?: string) => all<Handover>('handovers').filter((h) => !userId || h.userId === userId).sort((a, b) => b.date.localeCompare(a.date) || b.at.localeCompare(a.at));

/** Le calcul a changé depuis la validation (vente ou dépense ajoutée ensuite). */
export const changedSince = (d: SellerDay) => !!d.handover && Math.round(d.handover.expected) !== Math.round(d.toPay);

const ar = (n: number) => `${Math.round(n).toLocaleString('fr-FR')} Ar`;

/**
 * Versement du jour par PAGE (au lieu de par vendeur) : mêmes règles que la feuille d'un vendeur (ventes du jour,
 * espèces / mobile money encaissés ce jour, frais gardés par les livreurs, total à payer = espèces − frais), mais
 * regroupées par page. Une commande qui mélange plusieurs pages est répartie au prorata de ses articles.
 * Le montant reçu par page est tracé à part (id « ho_page:… ») : les versements par vendeur ne changent pas.
 */
export interface PageDay extends SellerDay { pageId: string; sellers: string[] }
export const pageKey = (pageId: string) => `page:${pageId}`;

export function pagesOfDay(date: string): PageDay[] {
  const users = all<User>('users').filter((u) => u.roleId !== SUPERADMIN_ROLE && u.roleId !== COURIER_ROLE);
  const ownerOf = (o: Order) => users.find((u) => isMine(o, u));
  const rows = new Map<string, PageDay & { ids: Set<string>; names: Set<string> }>();
  const row = (pageId: string) => {
    let r = rows.get(pageId);
    if (!r) {
      const name = pageLabel(pageId);
      r = { pageId, sellers: [], ids: new Set(), names: new Set(), user: { id: pageKey(pageId), fullName: name } as User, date, pages: [{ pageId, name, sales: 0 }], sales: 0, orders: 0,
        pay: { cash: 0, mvola: 0, orange: 0, airtel: 0, card: 0 }, shopCash: 0, courierCash: 0, fees: 0, expenses: 0, expenseMoves: [], toPay: 0, mobile: 0, outParcels: 0, cashOld: 0, cash1: 0, cash2: 0, fee1: 0, fee2: 0, feeMobile: 0, feeBy: { mvola: 0, orange: 0, airtel: 0 }, mobOld: [], mobLate: [], pending: [] };
      rows.set(pageId, r);
    }
    return r;
  };
  for (const l of salesLedger(date, date)) {
    const u = ownerOf(l.order); if (!u) continue;
    const r = row(rootOf(l.categoryId) || '_');
    r.sales += l.amount; r.pages[0].sales += l.amount; r.names.add(u.fullName);
    if (l.kind === 'sale') r.ids.add(l.order.id);
  }
  for (const o of all<Order>('orders')) {
    if (isStaffBuy(o)) continue; // vente interne (employé, prix d'achat) : hors versement (case « Prix d'achat » du rapport patron)
    const u = ownerOf(o); if (!u) continue;
    const old = saleDay(o) < date, first = old && date <= firstPayDay(saleDay(o));
    const oldCash = (r: PageDay, n: number) => { if (!old) return; if (first) r.cash1 += n; else r.cash2 += n; };
    const oldFee = (r: PageDay, n: number) => { if (!old) return; if (first) r.fee1 += n; else r.fee2 += n; };
    const oldItem = (r: PageDay, n: number, by: CashOld['by']) => { if (old && Math.round(n)) (r.cashOldItems ??= []).push({ orderId: o.id, number: o.number || '', client: o.name || '', day: saleDay(o), step: first ? 1 : 2, amount: n, by }); };
    const share = pageShare(o);
    // Frais livreur payés en MVola / Orange / Airtel : une commande de plusieurs pages ne compte ses frais qu'une fois,
    // sur une seule page (celle qui a la plus grande part de la commande).
    const feePage = [...share].sort((x, y) => y[1] - x[1])[0]?.[0];
    // Les frais de livraison ne sont jamais partagés entre plusieurs paiements : le montant entier (3 000, 4 000…) va
    // sur un seul paiement : les espèces du livreur si elles suffisent, sinon le paiement qui en porte la plus grande part.
    const cands: [string, number][] = (o.payments || []).filter((p) => !(p.method === 'cash' && p.receivedBy === 'courier')).map((p) => [p.id, p.receivedBy === 'courier' ? feeOfCourierPay(o, p.amount) : feeInShopPay(o, p.amount)]);
    const gotC = (o.payments || []).filter((p) => p.method === 'cash' && p.receivedBy === 'courier').reduce((t, p) => t + p.amount, 0);
    if (gotC > 0) cands.push(['courierCash', feeOfCourierPay(o, gotC)]);
    const feeTot = Math.round(cands.reduce((t, [, v]) => t + v, 0));
    // Le livreur garde d'abord ses frais sur les espèces qu'il a encaissées, si elles suffisent.
    const feeKey = !(feeTot > 0) ? '' : gotC >= feeTot ? 'courierCash' : [...cands].sort((x, y) => y[1] - x[1])[0][0];
    const wholeFee = (key: string) => (key === feeKey ? feeTot : 0);
    const add = (f: (r: PageDay, k: number) => void) => { for (const [p, k] of share) { const r = row(p); f(r, k); rows.get(p)!.names.add(u.fullName); } };
    for (const p of o.payments || []) {
      if (p.method === 'cash' && p.receivedBy === 'courier') continue;
      if ((p.method === 'mvola' || p.method === 'orange' || p.method === 'airtel') && o.status !== 'cancelled' && saleDay(o) === date && dayOf(p.at) > date) {
        const fl = wholeFee(p.id), ml = p.method;
        add((r, k) => { r.mobLate.push({ orderId: o.id, number: o.number || '', page: r.user.fullName, day: dayOf(p.at), method: ml, amount: (p.amount - fl) * k }); });
      }
      if (dayOf(p.at) !== date) continue;
      // Mobile Money noté « encaissé par le livreur » : l'argent arrive sur le téléphone de la boutique, mais le livreur y a
      // pris ses frais ; on retire sa part des frais de ce paiement (et non des espèces) pour ne pas gonfler MVola / Orange.
      const fs = wholeFee(p.id), m = p.method;
      add((r, k) => { r.pay[m] += p.amount * k; if (m === 'cash') { r.shopCash += p.amount * k; if (old) r.cashOld += (p.amount - fs) * k; oldCash(r, p.amount * k); r.fees += fs * k; oldFee(r, fs * k); oldItem(r, (p.amount - fs) * k, 'boutique'); }
        else if (m === 'mvola' || m === 'orange' || m === 'airtel') { if (r.pageId === feePage) { r.feeBy[m] += fs; r.feeMobile += fs; } if (old) r.mobOld.push({ orderId: o.id, number: o.number || '', page: r.user.fullName, day: saleDay(o), method: m, amount: (p.amount - fs) * k }); } });
    }
    if (o.courierSettledAt && dayOf(o.courierSettledAt) === date) {
      const got = (o.payments || []).filter((p) => p.method === 'cash' && p.receivedBy === 'courier').reduce((t, p) => t + p.amount, 0);
      const f = wholeFee('courierCash'); // frais entiers s'ils sont sur les espèces du livreur (sinon sur le Mobile Money)
      add((r, k) => { r.pay.cash += got * k; r.courierCash += got * k; r.fees += f * k; if (old) r.cashOld += (got - f) * k; oldCash(r, got * k); oldFee(r, f * k); oldItem(r, (got - f) * k, 'livreur'); });
    }
  }
  // Page dont le versement a été reçu ce jour mais sans vente restante (ex. vente devenue « vente interne ») : la ligne
  // reste visible pour pouvoir corriger ce versement.
  for (const h of all<Handover>('handovers')) if (h.date === date && h.status === 'received' && h.userId.startsWith('page:')) row(h.userId.slice(5));
  const list = [...rows.values()].map(({ ids, names, ...r }) => {
    r.orders = ids.size; r.sellers = [...names].sort((a, b) => a.localeCompare(b, 'fr'));
    r.mobOld.sort((a, b) => a.day.localeCompare(b.day)); r.mobLate.sort((a, b) => a.day.localeCompare(b.day));
    r.cashOldItems?.sort((a, b) => a.day.localeCompare(b.day));
    r.toPay = r.pay.cash - r.fees; r.mobile = r.pay.mvola + r.pay.orange + r.pay.airtel;
    const h = handoverOf(r.user.id, date); r.handover = h?.status === 'received' ? h : undefined;
    return r;
  }).filter((r) => r.sales || r.pay.cash || r.mobile || r.fees || r.handover);
  return list.sort((a, b) => Number(!!a.handover) - Number(!!b.handover) || b.sales - a.sales || a.user.fullName.localeCompare(b.user.fullName, 'fr'));
}

/** Part de chaque page dans une commande (au prorata des articles ; une seule page dans la plupart des cas). */
function pageShare(o: Order): Map<string, number> {
  const w = new Map<string, number>(); let tot = 0;
  for (const l of o.lines || []) { const p = variantPage(l.variantId) || '_'; const v = Math.max(0, (l.unitPrice || 0) * (l.qty || 0)); w.set(p, (w.get(p) ?? 0) + v); tot += v; }
  if (!w.size) w.set('_', 1);
  if (tot <= 0) { const k = 1 / w.size; for (const p of w.keys()) w.set(p, k); return w; }
  for (const [p, v] of w) w.set(p, v / tot);
  return w;
}

/**
 * Impayés vendeurs : un versement reçu avec un écart en moins (le vendeur a remis moins que prévu) reste à réclamer
 * au vendeur (ou à la page) jusqu'à ce qu'il le rembourse. Séparé des impayés clients : aucune formule existante ne change.
 */
export const gapDue = (h: Handover) => (h.status === 'received' && h.gap < -0.5 ? Math.max(0, -h.gap - (h.repaid || 0)) : 0);
/** Écarts encore à réclamer, des versements jusqu'au jour `upTo` inclus (`key` : un vendeur ou « page:… »). */
export const openGaps = (upTo: string, key?: string) => all<Handover>('handovers')
  .filter((h) => !h.deleted && h.date <= upTo && (!key || h.userId === key) && gapDue(h) > 0.5)
  .sort((a, b) => a.date.localeCompare(b.date) || a.userName.localeCompare(b.userName, 'fr'));
/** Total encore à réclamer pour un vendeur / une page, des jours AVANT `date`. */
export const gapsBefore = (key: string, date: string) => openGaps(addDays(date, -1), key).reduce((t, h) => t + gapDue(h), 0);

/** Le vendeur rembourse tout ou partie d'un écart. */
export async function repayGap(h: Handover, amount: number) {
  const due = gapDue(h);
  if (!(amount > 0) || !isFinite(amount)) throw new Error('Montant invalide.');
  if (amount > due + 0.5) throw new Error(`Il reste seulement ${ar(due)} à réclamer.`);
  const me = currentUser();
  await save('handovers', { id: h.id, repaid: (h.repaid || 0) + amount, repayments: [...(h.repayments || []), { at: new Date().toISOString(), amount, byName: me?.fullName }] } as Partial<Handover>);
  await audit('Impayé vendeur réglé', `${h.userName}, versement du ${h.date} : ${ar(amount)} remboursé (reste ${ar(due - amount)})`, 'handovers', h.id);
}
