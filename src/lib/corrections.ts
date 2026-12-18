// Corrections d'erreurs de saisie (super-admin et gérant) : annuler une vente ou une commande déjà terminée,
// corriger les quantités et prix d'une vente sur place, annuler une réception ou un mouvement de stock.
//
// Règle du stock : on ne recalcule jamais « à la main ». On additionne tous les mouvements déjà enregistrés pour
// l'opération, puis on ajoute le mouvement inverse exact. Le stock revient donc exactement à ce qu'il était, quel que
// soit le chemin suivi (vente sur place, livraison, retour, choix gardés, échange…). Tout reste dans l'historique.
import { all, bizNow, get, newId, save } from './db';
import { audit, currentUser } from './auth';
import { addMoves, variantLabel, type Product, type StockMove, type Variant } from './catalog';
import { assertOpenAt } from './closed';
import { canEditPayDate, isWalkIn, linePrice, type Order, type OrderLine, type PayMethod, type Payment } from './orders';
import type { Purchase, Reception } from './purchases';
import type { PurchaseStatus } from './catalog';
import { pointBefore } from './restorePoints';
import { variantPage } from './scope';

/** Statut d'un achat après annulation d'une réception. */
function statusAfterReceptionLines(prev: PurchaseStatus, lines: Purchase['lines']): PurchaseStatus {
  if (lines.every((l) => (l.qtyReceived || 0) >= l.qtyOrdered)) return 'received';
  if (lines.some((l) => (l.qtyReceived || 0) > 0)) return 'partial';
  return prev === 'received' || prev === 'partial' ? 'arrived' : prev;
}

/** Solde des mouvements de stock d'une opération, par variante (− : sorti du stock, + : entré). */
export function netMoves(refType: string, refId: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of all<StockMove>('stockMoves')) if (x.refType === refType && x.refId === refId) m.set(x.variantId, (m.get(x.variantId) ?? 0) + x.qty);
  for (const [k, v] of m) if (!v) m.delete(k);
  return m;
}

/** Remet le stock comme avant l'opération : un mouvement inverse par variante. */
async function reverseStock(refType: string, refId: string, label: string) {
  const net = netMoves(refType, refId);
  const at = bizNow();
  await addMoves([...net.entries()].map(([variantId, q]) => ({ variantId, qty: -q, type: (-q > 0 ? 'return' : 'adjust') as StockMove['type'], refType, refId, reason: `${label} — stock remis comme avant`, at })));
  return [...net.values()].reduce((s, q) => s + Math.abs(q), 0);
}

const shopPaid = (o: Order) => (o.payments || []).filter((p) => p.receivedBy === 'shop').reduce((s, p) => s + p.amount, 0);
const paid = (o: Order) => (o.payments || []).reduce((s, p) => s + p.amount, 0);
const dayIso = (o: Order) => (isWalkIn(o) ? o.createdAt : o.dispatchedAt || o.createdAt);

/**
 * Annule une vente ou une commande, quel que soit son état (même terminée) : stock remis exactement, et, si demandé,
 * l'argent reçu est rendu (paiement négatif, même moyen). Refusé si la semaine de la vente est déjà versée au patron.
 */
/** Vente sur place saisie par erreur (en double, erreur de saisie) : l'argent n'a jamais été reçu deux fois. */
export const voidCancelsMoney = (o: Order, reason: string) => isWalkIn(o) && (reason === 'Vente en double' || reason === 'Erreur de saisie');
export async function voidOrder(o: Order, reason: string, refund?: { amount: number; method: PayMethod }) {
  if (o.status === 'cancelled') throw new Error('Cette commande est déjà annulée.');
  assertOpenAt(dayIso(o), 'Annulation');
  await pointBefore(`annulation de ${o.number}`);
  const pcs = await reverseStock('order', o.id, `${o.number} annulée (${reason})`);
  const at = bizNow();
  const u = currentUser();
  // Vente en double / erreur de saisie : chaque paiement est annulé au même moment que lui, donc 0 Ar ce jour-là
  // (versement, caisse du jour), sans « argent rendu » le jour de l'annulation.
  const undo = voidCancelsMoney(o, reason);
  const pays: Payment[] = undo
    ? (o.payments || []).filter((p) => p.amount > 0).map((p) => ({ ...p, id: newId(), amount: -p.amount, note: `Annulation ${o.number} (${reason})`, userName: u?.fullName }))
    : refund && refund.amount > 0 ? [{ id: newId(), at, amount: -refund.amount, method: refund.method, receivedBy: 'shop', note: `Annulation ${o.number}`, userName: u?.fullName }] : [];
  const back = pays.reduce((t, p) => t - p.amount, 0);
  await save('orders', {
    id: o.id, status: 'cancelled', statusDates: { ...(o.statusDates || {}), cancelled: at }, cancelledById: u?.id, cancelledByName: u?.fullName, payments: [...(o.payments || []), ...pays],
    notes: [o.notes, `Annulée : ${reason}`].filter(Boolean).join('\n'),
    events: [...(o.events || []), { at, text: `Annulée (${reason}) : ${pcs} pièce(s) remises en stock${pays.length ? (undo ? `, argent de la vente remis à 0 (${back.toLocaleString('fr-FR')} Ar)` : `, ${back.toLocaleString('fr-FR')} Ar rendus`) : ''}`, user: u?.fullName }],
  });
  await audit('Vente annulée', `${o.number} — ${reason} : ${pcs} pièce(s) remises en stock${pays.length ? (undo ? `, argent de la vente remis à 0 (${back.toLocaleString('fr-FR')} Ar)` : `, ${back.toLocaleString('fr-FR')} Ar rendus au client`) : ''}`, 'orders', o.id);
}
/** Vente sur place déjà annulée (avant la remise à 0 automatique) dont l'argent compte encore. */
const isUndo = (p: Payment) => p.amount < 0 && (p.note || '').startsWith('Annulation');
export const canZeroVoided = (o: Order) => isWalkIn(o) && o.status === 'cancelled'
  && (o.payments || []).some((p) => p.amount > 0 && !(o.payments || []).some((q) => q.amount === -p.amount && q.at === p.at && q.method === p.method && isUndo(q)));
/** Remet à 0 Ar l'argent d'une vente sur place annulée : l'« argent rendu » du jour de l'annulation est retiré et
 *  chaque paiement est annulé à son propre moment (même moyen, même jour), comme une vente en double. */
export async function zeroVoidedWalkIn(o: Order) {
  if (!canZeroVoided(o)) throw new Error('Rien à remettre à 0 sur cette vente.');
  assertOpenAt(dayIso(o), 'Correction');
  await pointBefore(`remise à 0 de ${o.number}`);
  const u = currentUser();
  const pos = (o.payments || []).filter((p) => p.amount > 0);
  const total = pos.reduce((t, p) => t + p.amount, 0);
  const payments = [...pos, ...pos.map((p) => ({ ...p, id: newId(), amount: -p.amount, note: `Annulation ${o.number} (remise à 0)`, userName: u?.fullName }))];
  await save('orders', { id: o.id, payments, events: [...(o.events || []), { at: bizNow(), text: `Argent de la vente remis à 0 (${total.toLocaleString('fr-FR')} Ar)`, user: u?.fullName }] });
  await audit('Vente annulée remise à 0', `${o.number} : ${total.toLocaleString('fr-FR')} Ar ne comptent plus (vente en double)`, 'orders', o.id);
}
export const refundSuggested = (o: Order) => Math.max(0, isWalkIn(o) ? shopPaid(o) : paid(o));

/**
 * Corrige une vente sur place (quantités, prix, articles retirés) : le stock suit exactement la nouvelle vente.
 * La différence d'argent est enregistrée (rendue au client ou payée en plus) si demandé.
 */
export async function correctWalkInSale(o: Order, lines: OrderLine[], discount: number, reason: string, settle?: { amount: number; method: PayMethod }) {
  if (!isWalkIn(o)) throw new Error('Seules les ventes sur place se corrigent ici.');
  if (o.status === 'cancelled') throw new Error('Vente annulée.');
  assertOpenAt(o.createdAt, 'Correction');
  if (!lines.length) throw new Error('Il reste au moins un article : pour tout enlever, annulez la vente.');
  await pointBefore(`correction de ${o.number}`);
  const at = bizNow();
  const u = currentUser();
  const want = new Map<string, number>();
  for (const l of lines) want.set(l.variantId, (want.get(l.variantId) ?? 0) - l.qty);
  const now = netMoves('order', o.id);
  const ids = new Set([...want.keys(), ...now.keys()]);
  const moves = [...ids].map((variantId) => ({ variantId, qty: (want.get(variantId) ?? 0) - (now.get(variantId) ?? 0) })).filter((m) => m.qty);
  await addMoves(moves.map((m) => ({ ...m, type: (m.qty > 0 ? 'return' : 'sale') as StockMove['type'], refType: 'order', refId: o.id, reason: `${o.number} corrigée (${reason})`, at })));
  const fixed = lines.map((l) => ({ ...l, qtyKept: l.qty, qtyReturned: 0 }));
  const pays: Payment[] = settle && settle.amount ? [{ id: newId(), at, amount: settle.amount, method: settle.method, receivedBy: 'shop', note: `Correction ${o.number}`, userName: u?.fullName }] : [];
  const before = o.lines.map((l) => `${l.qty}×${l.unitPrice.toLocaleString('fr-FR')}`).join(', ');
  const after = fixed.map((l) => `${l.qty}×${l.unitPrice.toLocaleString('fr-FR')}`).join(', ');
  await save('orders', {
    id: o.id, lines: fixed, adjusts: undefined, discount, payments: [...(o.payments || []), ...pays],
    events: [...(o.events || []), { at, text: `Vente corrigée (${reason}) : ${before} → ${after}${o.discount !== discount ? ` ; remise ${o.discount} → ${discount}` : ''}`, user: u?.fullName }],
  });
  await audit('Vente corrigée', `${o.number} — ${reason} : ${before} → ${after}${pays.length ? ` ; ${settle!.amount > 0 ? 'payé en plus' : 'rendu'} ${Math.abs(settle!.amount).toLocaleString('fr-FR')} Ar` : ''}`, 'orders', o.id);
}

/**
 * Corrige la remise d'une commande livraison déjà terminée (remise oubliée par le vendeur) : gérant / super-admin.
 * Pas de mouvement de stock ; le total, le reste à payer et les rapports se recalculent. Historique gardé.
 */
export async function correctDiscount(o: Order, discount: number, reason: string) {
  if (isWalkIn(o)) throw new Error('Vente sur place : utilisez « Modifier / corriger la vente ».');
  if (o.status === 'cancelled') throw new Error('Commande annulée.');
  const d = Math.max(0, Math.round(discount || 0));
  if (d === (o.discount || 0)) return;
  assertOpenAt(o.dispatchedAt || o.createdAt, 'Correction de la remise');
  const at = bizNow();
  const u = currentUser();
  const text = `Remise corrigée : ${(o.discount || 0).toLocaleString('fr-FR')} Ar → ${d.toLocaleString('fr-FR')} Ar${reason.trim() ? ` — ${reason.trim()}` : ''}`;
  await save('orders', { id: o.id, discount: d, events: [...(o.events || []), { at, text, user: u?.fullName }] });
  await audit('Remise corrigée', `${o.number} — ${text}`, 'orders', o.id, 'high');
}

/** Annule une réception (erreur de saisie) : stock retiré exactement, quantités reçues des achats remises. */
export async function cancelReception(r: Reception & { cancelled?: boolean }, reason: string) {
  if (r.cancelled) throw new Error('Réception déjà annulée.');
  await pointBefore(`annulation de ${r.number}`);
  const pcs = await reverseStock('reception', r.id, `${r.number} annulée (${reason})`);
  for (const pid of r.purchaseIds) {
    const p = get<Purchase>('purchases', pid); if (!p) continue;
    const lines = p.lines.map((l) => { const got = r.items.filter((i) => i.purchaseId === pid && i.lineId === l.id).reduce((s, i) => s + i.qty, 0); return got ? { ...l, qtyReceived: Math.max(0, (l.qtyReceived || 0) - got) } : l; });
    await save('purchases', { id: p.id, lines, status: statusAfterReceptionLines(p.status, lines) });
  }
  await save('receptions', { id: r.id, cancelled: true, cancelledAt: new Date().toISOString(), cancelledBy: currentUser()?.fullName, cancelReason: reason });
  await audit('Réception annulée', `${r.number} — ${reason} : ${pcs} pièce(s) retirées du stock`, 'receptions', r.id);
}

/**
 * Annule une commande Chine déjà reçue (erreur) : ses réceptions sont annulées (pièces retirées exactement du stock),
 * puis la commande passe « annulée ». Refusé si une réception mélange plusieurs commandes (à annuler à part).
 */
export async function voidPurchase(p: Purchase, reason: string) {
  const recs = all<Reception & { cancelled?: boolean }>('receptions').filter((r) => !r.cancelled && r.purchaseIds.includes(p.id));
  const mixed = recs.filter((r) => r.purchaseIds.length > 1);
  if (mixed.length) throw new Error(`La réception ${mixed.map((r) => r.number).join(', ')} contient aussi d’autres commandes : annulez-la d’abord depuis Réceptions.`);
  await pointBefore(`annulation de ${p.number}`);
  for (const r of recs) await cancelReception(r, `${p.number} annulée : ${reason}`);
  const fresh = get<Purchase>('purchases', p.id)!;
  await save('purchases', { id: p.id, status: 'cancelled', statusDates: { ...(fresh.statusDates || {}), cancelled: new Date().toISOString().slice(0, 10) }, notes: [fresh.notes, `Annulée : ${reason}`].filter(Boolean).join('\n') });
  await audit('Commande Chine annulée', `${p.number} — ${reason}${recs.length ? ` : ${recs.length} réception(s) annulée(s), stock retiré` : ''}`, 'purchases', p.id);
}

/** Annule un mouvement de stock saisi à la main (ajustement, inventaire, stock initial) : mouvement inverse. */
export async function cancelMove(m: StockMove, reason: string) {
  if (m.refType && !['inventory', 'adjust'].includes(m.refType)) throw new Error('Ce mouvement vient d’une vente, d’une livraison ou d’une réception : corrigez ou annulez cette opération à la place.');
  if (all<StockMove>('stockMoves').some((x) => x.refType === 'cancel' && x.refId === m.id)) throw new Error('Ce mouvement est déjà annulé.');
  await pointBefore('annulation d’un mouvement de stock');
  await addMoves({ variantId: m.variantId, qty: -m.qty, type: 'adjust', refType: 'cancel', refId: m.id, reason: `Annulation du mouvement du ${new Date(m.at).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} (${reason})`, at: bizNow() });
  await audit('Mouvement de stock annulé', `${m.qty > 0 ? '+' : ''}${m.qty} (${m.reason ?? m.type}) — ${reason}`, 'stockMoves', m.id);
}
export const isMoveCancelled = (m: StockMove) => all<StockMove>('stockMoves').some((x) => x.refType === 'cancel' && x.refId === m.id);

/** Commande livrée : l'article donné au client n'est pas celui saisi (autre couleur, autre référence…) → on change la référence
 *  de la ligne. Seulement au même prix : le total, les paiements et les rapports ne bougent pas ; le stock suit (l'ancien revient, le nouveau sort). */
export const swapPriceOk = (l: OrderLine, variantId: string) => { const n = linePrice(variantId, !!l.wholesale); return n > 0 && (n === l.unitPrice || n === linePrice(l.variantId, !!l.wholesale)); };
export const canSwapLine = (o: Order, l: OrderLine) => !isWalkIn(o) && ['delivered', 'partial'].includes(o.status) && o.kind !== 'exchange' && !l.lotKey && !l.serials?.length && (l.qtyKept ?? 0) > 0;
export async function swapLineVariant(o: Order, lineId: string, variantId: string, reason: string) {
  const l = o.lines.find((x) => x.id === lineId);
  if (!l || !canSwapLine(o, l)) throw new Error('Cet article ne peut pas être changé ici.');
  if (variantId === l.variantId) return;
  if (!swapPriceOk(l, variantId)) throw new Error('Prix différent : faites un « Retour / échange ».');
  assertOpenAt(o.dispatchedAt || o.createdAt, "Changement d'article");
  const k = l.qtyKept ?? 0; const at = bizNow(); const u = currentUser();
  const name = (id: string) => { const v = get<Variant>('variants', id); const p = v && get<Product>('products', v.productId); return `${p?.name ?? '?'} ${variantLabel(v)}`.trim(); };
  const text = `Article changé : ${name(l.variantId)} → ${name(variantId)} (× ${k})${reason.trim() ? ` — ${reason.trim()}` : ''}`;
  await addMoves([
    { variantId: l.variantId, qty: k, type: 'return', refType: 'order', refId: o.id, reason: `${o.number} : article changé`, at },
    { variantId, qty: -k, type: 'sale', refType: 'order', refId: o.id, reason: `${o.number} : article changé`, at },
  ]);
  await save('orders', { id: o.id, lines: o.lines.map((x) => (x.id === lineId ? { ...x, variantId } : x)), events: [...(o.events || []), { at, text, user: u?.fullName }] });
  await audit('Article changé', `${o.number} — ${text}`, 'orders', o.id, 'high');
}

/** Responsable / super admin : article « Sans page » (produit sans page ou supprimé) → on le remplace par le vrai article
 *  du catalogue. Le prix de la vente ne change pas (total, paiements identiques) ; la vente passe sur la page du nouvel
 *  article ; le stock suit (l'ancien revient, le nouveau sort) pour la quantité déjà sortie. */
export async function relinkNoPageLine(o: Order, lineId: string, variantId: string, reason: string) {
  if (!canEditPayDate()) throw new Error('Seuls le Responsable et le super admin peuvent faire ce changement.');
  const l = o.lines.find((x) => x.id === lineId);
  if (!l || l.isChoice || o.status === 'cancelled') throw new Error('Cet article ne peut pas être changé ici.');
  if (variantPage(l.variantId)) throw new Error('Cet article a déjà une page.');
  if (!variantPage(variantId)) throw new Error('Choisissez un article qui a une page.');
  assertOpenAt(isWalkIn(o) ? o.createdAt : o.dispatchedAt || o.createdAt, "Changement d'article");
  const out = Math.min(l.qty, Math.max(0, -(netMoves('order', o.id).get(l.variantId) ?? 0)));
  const at = bizNow(); const u = currentUser();
  const name = (id: string) => { const v = get<Variant>('variants', id); const p = v && get<Product>('products', v.productId); return `${p?.name ?? 'Article supprimé'} ${variantLabel(v)}`.trim(); };
  const text = `Article sans page remplacé : ${name(l.variantId)} → ${name(variantId)} (× ${l.qty}, prix inchangé)${reason.trim() ? ` — ${reason.trim()}` : ''}`;
  if (out > 0) await addMoves([
    { variantId: l.variantId, qty: out, type: 'return', refType: 'order', refId: o.id, reason: `${o.number} : article sans page remplacé`, at },
    { variantId, qty: -out, type: 'sale', refType: 'order', refId: o.id, reason: `${o.number} : article sans page remplacé`, at },
  ]);
  await save('orders', { id: o.id, lines: o.lines.map((x) => (x.id === lineId ? { ...x, variantId } : x)), events: [...(o.events || []), { at, text, user: u?.fullName }] });
  await audit('Article sans page remplacé', `${o.number} — ${text}`, 'orders', o.id, 'high');
}

/** Responsable : corrige le prix d'un article d'une vente déjà enregistrée (prix de gros coché par erreur, prix mal saisi).
 *  Le prix devient « manuel » ; la correction est notée dans l'historique et le journal. */
export async function fixLinePrice(o: Order, lineId: string, price: number, reason: string) {
  if (!canEditPayDate()) throw new Error('Seul le Responsable peut corriger le prix.');
  const l = o.lines.find((x) => x.id === lineId);
  if (!l) throw new Error('Article introuvable.');
  if (!(price >= 0) || !isFinite(price)) throw new Error('Prix invalide.');
  if (price === l.unitPrice && !l.wholesale) return;
  assertOpenAt(o.dispatchedAt || o.createdAt, 'Correction du prix');
  const at = bizNow(); const u = currentUser();
  const v = get<Variant>('variants', l.variantId); const p = v && get<Product>('products', v.productId);
  const ar = (n: number) => `${Math.round(n).toLocaleString('fr-FR')} Ar`;
  const text = `Prix corrigé : ${`${p?.name ?? '?'} ${variantLabel(v)}`.trim()} ${ar(l.unitPrice)} → ${ar(price)}${l.wholesale ? ' (prix de gros retiré)' : ''}${reason.trim() ? ` — ${reason.trim()}` : ''}`;
  await save('orders', { id: o.id, lines: o.lines.map((x) => (x.id === lineId ? { ...x, unitPrice: price, priceManual: true, wholesale: false, keptPrice: undefined, keptWholesale: undefined } : x)), events: [...(o.events || []), { at, text, user: u?.fullName }] });
  await audit('Prix corrigé', `${o.number} — ${text}`, 'orders', o.id, 'high');
}
