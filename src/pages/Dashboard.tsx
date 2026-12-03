// Accueil : tableau de bord adapté au rôle (chiffres de la période, trésorerie, stock, livreurs, meilleurs articles).
import { useMemo, useState } from 'react';
import { setMeta } from '../lib/db';
import { fmtAr, fmtNum, productStock, type Product } from '../lib/catalog';
import { bucketOf, type Prospect } from '../lib/prospects';
import { rootOf } from '../lib/scope';
import { get } from '../lib/db';
import type { Category } from '../lib/catalog';
import { OrderRow } from './Orders';
import { anomalies, boostRoi, coverage, sameDayLastWeek, targets } from '../lib/insights';
import { messagesByPage } from '../lib/boosts';
import { addDays, mondayOf } from '../lib/money';
import { ACCOUNTS, courierBalance, today as todayYmd, type AccountId, type CashMove, type FinanceCategory, dayOf } from '../lib/money';
import { bucketFor, groupBy, kpis, pendingPurchases, previousPeriod, productLabel, salesLedger, series, stockValue, stockByPage, dormant } from '../lib/analytics';
import { PeriodPicker, defaultPeriod, type Period } from '../ui/period';
import { BarChart, CompareChart, type Pair } from '../ui/chart';
import { Delta } from './Reports';
import { useMyScope } from '../lib/scope';
import { firstPayDay, payDay, situation, type PageSit } from '../lib/situation';
import { daySynthesis } from '../lib/synthesis';
import type { Courier, PayMethod } from '../lib/orders';
import { roleOf, SUPERADMIN_ID, useCan, useCurrentUser, type User, useMe } from '../lib/auth';
import { useMeta, useTable } from '../lib/db';
import { allDeltas } from '../lib/boosts';
import { usdRate } from '../lib/payouts';
import type { Order } from '../lib/orders';
import { isPickupZone, isWalkIn } from '../lib/orders';
import { MyDeliveriesPage } from './MyDeliveries';
import { DEFAULT_COMPANY, useCompany } from '../lib/settings';
import { useSyncStatus } from '../lib/sync';
import { Choice, IconButton, Modal, PageHead, timeAgo } from '../ui/kit';
import { Icon } from '../ui/icons';

export function DashboardPage() {
  const me = useMe();
  const can = useCan();
  if (me.courierId && can('courier.self') && !can('orders.create')) return <MyDeliveriesPage />;
  return <Board />;
}

function Board() {
  const me = useMe();
  const can = useCan();
  const company = useCompany();
  const users = useTable<User>('users');
  const orders = useTable<Order>('orders');
  const scope = useMyScope();
  const status = useSyncStatus();
  const cloud = useMeta('cloud', null);
  const lastFile = useMeta<string | null>('lastFileBackup', null);
  const lastCloud = useMeta<string | null>('lastCloudBackup', null);
  const lastBackup = [lastFile, lastCloud].filter(Boolean).sort().pop() ?? undefined;
  const hour = new Date().getHours();
  const hello = hour < 12 ? 'Bonjour' : hour < 18 ? 'Bon après-midi' : 'Bonsoir';
  const today = new Date().toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const team = users.filter((u) => u.id !== SUPERADMIN_ID && u.active);

  const steps = [
    { done: company.name !== DEFAULT_COMPANY.name || !!company.logo, title: 'Personnaliser la société', text: 'Nom, logo, couleur, téléphone pour les tickets.', href: '#/parametres/societe', perm: 'settings.company' },
    { done: !!cloud, title: 'Relier cet appareil au cloud', text: 'Pour partager les données entre tous les appareils et les mettre à l’abri.', href: '#/parametres/cloud', perm: 'backup.manage' },
    { done: team.length > 0, title: "Créer les comptes de l'équipe", text: 'Vendeurs, propriétaire, magasinier : chacun avec son rôle.', href: '#/utilisateurs', perm: 'users.manage' },
    { done: !!lastBackup, title: 'Faire une première sauvegarde', text: 'Un fichier à garder en lieu sûr.', href: '#/parametres/sauvegarde', perm: 'backup.manage' },
  ].filter((s) => can(s.perm));
  const doneCount = steps.filter((s) => s.done).length;

  const mgr = me.roleId === 'role-superadmin'; // super admin seulement
  return (
    <>
      <PageHead title={`${hello}, ${me.fullName.split(' ')[0]}`} subtitle={<span style={{ textTransform: 'capitalize' }}>{today}</span>} />

      {/* Ordre de l'accueil : résumé, dépenses et bénéfice (+ graphique), trésorerie et stock, commandes, meilleures ventes, situation par page, ventes, argent/stock/alertes, stock faible, mise en route. */}
      {(can('reports.view') || can('treasury.view')) ? <><ManagerSummary /><ManagerMoney /><ManagerChart /><ManagerTreasury /></> : can('orders.create') || can('pos.sell') ? <>{me.roleId === 'role-manager' && <ManagerSummary />}<SellerBoard name={me.fullName} /></> : null}
      {!(can('reports.view') || can('treasury.view')) && can('catalog.view') && <StockTotal />}
      {/* Accueil du super admin : sans les tuiles Commandes ni Caisse du jour. */}
      {!mgr && can('orders.create') && <OrdersState />}
      {!mgr && can('cashday.use') && (
        <div className="card row-between daycash-shortcut">
          <div><h3>Caisse du jour</h3><p className="small muted">Saisir une dépense de la caisse commune ou envoyer le récapitulatif global du jour.</p></div>
          <div className="row" style={{ gap: 8 }}>
            <a className="btn btn-ghost" href="#/caisse-du-jour"><Icon name="wallet" />Dépense</a>
            <a className="btn btn-primary" href="#/caisse-du-jour"><Icon name="share" />Récap WhatsApp</a>
          </div>
        </div>
      )}

      {(can('reports.view') || can('treasury.view')) && <CourierRecap />}
      {(can('orders.create') || can('pos.sell')) && <BestSellers />}
      {(can('reports.view') || can('treasury.view')) && <><SituationCard foldable={me.roleId === 'role-superadmin'} /><ManagerSales /><SalesExtras /><h2 className="dash-title">Argent, stock et alertes</h2>{can('catalog.view') && <StockTotal />}<Watchlist /><ManagerMore /></>}
      {can('catalog.view') && <LowStock />}
      {steps.length > 0 && doneCount < steps.length && (
        <div className="card stack">
          <div className="row-between">
            <div><h2>Mise en route</h2><p className="muted small">{doneCount} sur {steps.length} terminées</p></div>
          </div>
          <ol className="checklist">
            {steps.map((s, i) => (
              <li key={s.title} className={s.done ? 'step-done' : ''}>
                <a href={s.href}>
                  <span className="step-mark">{s.done ? <Icon name="check" size={16} /> : i + 1}</span>
                  <span className="list-item-main">
                    <span className="step-title" style={{ fontWeight: 700, display: 'block' }}>{s.title}</span>
                    <span className="small muted">{s.text}</span>
                  </span>
                  <Icon name="chevronRight" />
                </a>
              </li>
            ))}
          </ol>
        </div>
      )}

      <div className="grid-2">
        {can('users.manage') && (
          <a className="card stat" href="#/utilisateurs" style={{ textDecoration: 'none', color: 'inherit' }}>
            <span className="muted small">Comptes actifs dans l'équipe</span>
            <span className="stat-value">{team.length}</span>
            <span className="small muted">Mots de passe donnés par vous</span>
          </a>
        )}
        <div className="card stat">
          <span className="muted small">Synchronisation</span>
          <span className="stat-value" style={{ fontSize: '1.4rem', display: 'flex', alignItems: 'center', gap: 10 }}>
            <Icon name={status.state === 'ok' ? 'cloud' : status.state === 'off' ? 'database' : 'cloudOff'} size={26} />
            {{ ok: 'À jour', syncing: 'En cours…', offline: 'Hors connexion', error: 'Problème', off: 'Cet appareil seul' }[status.state]}
          </span>
          <span className="small muted">
            {status.state === 'off' ? 'Les données restent sur cet appareil.' : `Dernière fois ${timeAgo(status.lastSync)}${status.pending ? ` · ${status.pending} en attente` : ''}`}
          </span>
        </div>
        {can('backup.manage') && (
          <div className="card stat">
            <span className="muted small">Dernière sauvegarde</span>
            <span className="stat-value" style={{ fontSize: '1.4rem' }}>{lastBackup ? timeAgo(lastBackup) : 'Aucune'}</span>
            <span className="small muted">Les données sont aussi enregistrées sur l'appareil à chaque action.</span>
          </div>
        )}
      </div>

      {!can('users.manage') && (
        <div className="card stack-s">
          <h2>Votre espace</h2>
          <p className="muted">Vous êtes connecté(e) en tant que <strong>{roleOf(me)?.name}</strong>. {roleOf(me)?.description}</p>
        </div>
      )}
    </>
  );
}

const pct = (n: number) => (Math.abs(n) < 0.0005 ? 0 : n * 100).toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' %';

function usePeriod() {
  const saved = useMeta<Period | null>('dashPeriod', null);
  // Jour défini ou dates libres : on garde les dates choisies ; sinon la période relative est recalculée (aujourd'hui, hier…).
  const p = saved?.key && saved.key !== 'custom' && saved.key !== 'day' ? defaultPeriod(saved.key) : saved ?? defaultPeriod('today');
  return [p, (v: Period) => setMeta('dashPeriod', v)] as const;
}

/** 1. Ventes de la période (en premier). */
function ManagerSummary() { return <ManagerBoard part="summary" />; }
function ManagerSales() { return <ManagerBoard part="sales" />; }
function ManagerMoney() { return <ManagerBoard part="money" />; }
function ManagerChart() { return <ManagerBoard part="chart" />; }
/** 4. Dépenses, bénéfice, évolution par jour, trésorerie, stock, meilleurs articles. */
function ManagerMore() { return <ManagerBoard part="more" />; }
function ManagerTreasury() { return <ManagerBoard part="treasury" />; }

function ManagerBoard({ part }: { part: 'summary' | 'sales' | 'money' | 'chart' | 'more' | 'treasury' }) {
  const can = useCan();
  const cost = can('costs.view');
  const orders = useTable<Order>('orders'); const moves = useTable('cashMoves'); useTable('variants'); useTable('stockMoves'); useTable('purchases'); useTable('courierSettlements');
  const couriers = useTable<Courier>('couriers');
  const [period, setPeriod] = usePeriod();
  const [showExp, setShowExp] = useState(false);
  const from = period.from ?? '2000-01-01', to = period.to ?? todayYmd();
  // Boost Facebook de la période (dépense du jour saisie dans Boosts, convertie en ariary) : même calcul que le rapport au patron.
  const boostAr = useBoostAr(from, to);
  const seeBoost = canSeeBoostProfit(useMe().roleId);
  const lines = useMemo(() => salesLedger(from, to), [from, to, orders, moves]);
  const k = kpis(lines, from, to);
  // Bénéfice net du Résumé : comme le rapport au patron, boost compris.
  const netAll = k.net - boostAr;
  const [netOpen, setNetOpen] = useState(false);
  const prev = previousPeriod(from, to);
  const kp = useMemo(() => kpis(salesLedger(prev.from, prev.to), prev.from, prev.to), [prev.from, prev.to, orders, moves]);
  const b0 = bucketFor(from, to);
  const bucket = b0 === 'hour' ? 'day' : b0; // au minimum par jour (le détail par heure n'est plus affiché)
  const pts = series(lines, from, to, bucket);
  const top = groupBy(lines, (l) => l.productId, productLabel).slice(0, 5);
  const byPage = groupBy(lines, (l) => rootOf(l.categoryId) || '_', (id) => ({ label: id === '_' ? 'Sans page' : get<Category>('categories', id)?.name ?? '?' })).filter((g) => Math.round(g.revenue) !== 0).sort((a, b) => b.revenue - a.revenue);
  const readings = useTable('boostReadings');
  const msgs = useMemo(() => messagesByPage(from, to), [from, to, readings]);
  const msgTotal = [...msgs.values()].reduce((t, n) => t + n, 0);
  const stock = stockValue();
  const purchases = pendingPurchases();
  const out = orders.filter((o) => o.status === 'out');
  const dorm = useMemo(() => dormant(60).slice(0, 5), [orders]);
  const all = [
    { label: "Chiffre d'affaires", value: fmtAr(k.revenue), cur: k.revenue, prev: kp.revenue, show: true, part: 'sales', strong: true },
    { label: `Ventes (${k.shopOrders} sur place · ${k.onlineOrders} en ligne)`, value: String(k.orders), cur: k.orders, prev: kp.orders, show: true, part: 'sales' },
    { label: 'Panier moyen', value: fmtAr(k.avgBasket), cur: k.avgBasket, prev: kp.avgBasket, show: true, part: 'sales' },
    { label: 'Taux de retour', value: pct(k.returnRate), cur: k.returnRate, prev: kp.returnRate, show: true, isPct: true, invert: true, part: 'sales' },
    { label: 'Dépenses', value: fmtAr(k.expenses), cur: k.expenses, prev: kp.expenses, show: true, invert: true, part: 'summary-dup' },
    { label: 'Bénéfice brut', value: fmtAr(k.gross), cur: k.gross, prev: kp.gross, show: cost, strong: true, part: 'more' },
    { label: k.net >= 0 ? 'Bénéfice net' : 'Perte nette', value: fmtAr(k.net), cur: k.net, prev: kp.net, show: cost, strong: true, part: 'summary-dup' },
    { label: 'Taux de marge', value: pct(k.margin), cur: k.margin, prev: kp.margin, show: cost, isPct: true, part: 'more' },
  ] as { label: string; value: string; cur: number; prev: number; show: boolean; part: string; strong?: boolean; isPct?: boolean; invert?: boolean }[];
  const tiles = all.filter((t) => t.show && t.part === (part === 'money' ? 'more' : part));
  const periodLabel = period.key === 'today' ? "Aujourd'hui" : period.from && period.to ? (period.from === period.to ? new Date(`${period.from}T12:00:00`).toLocaleDateString('fr-FR') : `Du ${new Date(`${period.from}T12:00:00`).toLocaleDateString('fr-FR')} au ${new Date(`${period.to}T12:00:00`).toLocaleDateString('fr-FR')}`) : 'Toute la période';
  if (part === 'summary') return (
    <section className="card summary-hero">
      <div className="summary-head">
        <div><h2>Résumé</h2><p className="small muted">{periodLabel}</p></div>
        <div className="summary-tools"><PeriodPicker value={period} onChange={setPeriod} />{can('reports.view') && <a className="link-btn summary-link" href="#/rapports/patron">Rapport au patron ›</a>}</div>
      </div>
      <div className={`summary-grid ${seeBoost ? 'g5' : ''}`}>
        <div className="sm-cell"><span className="sm-label">Chiffre d’affaires</span><strong className="sm-value num">{fmtAr(k.revenue)}</strong><span className="sm-delta"><Delta cur={k.revenue} prev={kp.revenue} /></span></div>
        <button type="button" className="sm-cell sm-click" title="Voir le détail des dépenses" onClick={() => setShowExp(true)}><span className="sm-label">Dépenses <span className="sm-see">voir ›</span></span><strong className="sm-value num">{fmtAr(k.expenses)}</strong><span className="sm-delta"><Delta cur={k.expenses} prev={kp.expenses} invert /></span></button>
        <div className="sm-cell"><span className="sm-label">Reste <span className="muted">(CA − dépenses)</span></span><strong className={`sm-value num ${k.revenue - k.expenses < 0 ? 'neg' : ''}`}>{fmtAr(k.revenue - k.expenses)}</strong><span className="sm-delta"><Delta cur={k.revenue - k.expenses} prev={kp.revenue - kp.expenses} /></span></div>
        {seeBoost && <BoostProfitCell value={k.gross - boostAr} cost={k.cost} boost={boostAr} />}
        {(cost || seeBoost) && <button type="button" className="sm-cell sm-strong sm-click-net" aria-expanded={netOpen} title="Voir le calcul" onClick={() => setNetOpen(!netOpen)}><span className="sm-label">{netAll >= 0 ? 'Bénéfice net' : 'Perte nette'}</span><strong className="sm-value num">{fmtAr(netAll)}</strong>{netOpen && <span className="sm-delta">CA − prix d’achat ({fmtAr(k.cost)}) − dépenses ({fmtAr(k.expenses)}) − boost ({fmtAr(boostAr)})</span>}</button>}
      </div>
      {showExp && <ExpenseList from={from} to={to} label={periodLabel} onClose={() => setShowExp(false)} />}
    </section>
  );
  if (part === 'sales') return (
    <>
      <h2 className="dash-title">Ventes</h2>
      <div className="stat-grid">
        {tiles.map((t) => (
          <div key={t.label} className={`card stat ${t.strong ? 'stat-strong' : ''}`}>
            <span className="small muted">{t.label}</span>
            <strong className={`stat-value num ${t.cur < 0 ? 'neg' : ''}`}>{t.value}</strong>
            <span className="small muted"><Delta cur={t.cur} prev={t.prev} pct={t.isPct} invert={t.invert} /> vs période précédente</span>
            {t.label === "Chiffre d'affaires" && msgTotal > 0 && <span className="small msg-hint"><a href="#/boosts/suivi">{fmtNum(msgTotal)} messages (boosts)</a> · {fmtAr(k.revenue / msgTotal)} par message</span>}
          </div>
        ))}
      </div>
      {byPage.length > 0 && <div className="card card-flush">
        <div className="card-pad"><h2>Chiffre d’affaires par page</h2></div>
        <div className="table-wrap"><table className="table"><thead><tr><th>Page</th><th className="t-num">CA</th><th className="t-num">Part</th><th className="t-num">Pièces</th><th className="t-num">Ventes</th>{cost && <th className="t-num">Bénéfice brut</th>}</tr></thead>
          <tbody>{byPage.map((g) => <tr key={g.key}><td><strong>{g.label}</strong><div className="bar-track mini"><span className="bar-fill" style={{ width: `${k.revenue ? Math.max(2, (g.revenue / k.revenue) * 100) : 0}%` }} /></div></td><td className="t-num">{fmtAr(g.revenue)}{msgs.get(g.key) ? <div className="small muted msg-hint">{fmtNum(msgs.get(g.key)!)} messages · {fmtAr(g.revenue / msgs.get(g.key)!)}/msg</div> : null}</td><td className="t-num">{pct(k.revenue ? g.revenue / k.revenue : 0)}</td><td className="t-num">{g.qty}</td><td className="t-num">{g.orders}</td>{cost && <td className="t-num">{fmtAr(g.gross)}</td>}</tr>)}</tbody>
          <tfoot><tr className="t-total"><td>Total</td><td className="t-num">{fmtAr(byPage.reduce((t, g) => t + g.revenue, 0))}{msgTotal ? <div className="small muted msg-hint">{fmtNum(msgTotal)} messages · {fmtAr(byPage.reduce((t, g) => t + g.revenue, 0) / msgTotal)}/msg</div> : null}</td><td className="t-num">100 %</td><td className="t-num">{byPage.reduce((t, g) => t + g.qty, 0)}</td><td className="t-num">{k.orders}</td>{cost && <td className="t-num">{fmtAr(byPage.reduce((t, g) => t + g.gross, 0))}</td>}</tr></tfoot></table></div>
      </div>}
    </>
  );
  if (part === 'money') return tiles.length === 0 ? null : (
    <>
      <h2 className="dash-title">Dépenses et bénéfice</h2>
      <div className="stat-grid">
        {tiles.map((t) => (
          <div key={t.label} className={`card stat ${t.strong ? 'stat-strong' : ''}`}>
            <span className="small muted">{t.label}</span>
            <strong className={`stat-value num ${t.cur < 0 ? 'neg' : ''}`}>{t.value}</strong>
            <span className="small muted"><Delta cur={t.cur} prev={t.prev} pct={t.isPct} invert={t.invert} /> vs période précédente</span>
          </div>
        ))}
      </div>
    </>
  );
  // Trésorerie et stock côte à côte.
  if (part === 'treasury') return (
    <div className="grid-2" style={{ alignItems: 'start' }}>
        {can('treasury.view') && (
          <TreasuryDay />
        )}
        <div className="card stack-s">
          <h2>Stock et arrivages</h2>
          <table className="kv-table"><tbody>
            <tr><td>Pièces en stock</td><td>{stock.pieces.toLocaleString('fr-FR')}</td></tr>
            {cost && <tr><td>Valeur du stock (coût)</td><td>{fmtAr(stock.value)}</td></tr>}
            <tr><td>Valeur du stock (prix de vente)</td><td>{fmtAr(stock.retail)}</td></tr>
            <tr><td>Arrivages en attente</td><td>{purchases.count} commande(s) · {purchases.pieces.toLocaleString('fr-FR')} pcs</td></tr>
            {cost && purchases.unpaidAr > 0 && <tr><td>Reste à payer aux fournisseurs</td><td>{fmtAr(purchases.unpaidAr)}</td></tr>}
            <tr><td>En livraison maintenant</td><td>{out.length} commande(s)</td></tr>
          </tbody></table>
        </div>
    </div>
  );
  if (part === 'chart') return <WeekCompare cost={cost} />;
  return (
    <>
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="card stack-s">
          <h2>Articles dormants</h2>
          <p className="small muted">En stock, aucune vente depuis 60 jours.</p>
          {dorm.length === 0 ? <p className="small muted">Aucun.</p> : (
            <table className="kv-table"><tbody>{dorm.map((d) => <tr key={d.p.id}><td>{d.p.name} <span className="muted small">· {d.p.code}</span></td><td>{d.qty} pcs</td></tr>)}</tbody></table>
          )}
        </div>
      </div>
    </>
  );
}

/** Bénéfice après boost : visible par le super admin, l'admin et le responsable seulement. */
const canSeeBoostProfit = (roleId?: string) => ['role-superadmin', 'role-admin', 'role-manager'].includes(roleId ?? '');
/** Boost Facebook d'une période en ariary (dépense du jour saisie dans Boosts × taux) : même calcul que le rapport au patron. */
function useBoostAr(from: string, to: string) {
  const readings = useTable('boostReadings'); useTable('boosts');
  return useMemo(() => allDeltas().filter((x) => x.r.date >= from && x.r.date <= to).reduce((t, x) => t + x.spend, 0) * usdRate(), [from, to, readings]);
}
/** Case « Bénéfice après boost » = CA − prix d'achat − boost ; le calcul s'affiche au clic. */
function BoostProfitCell({ value, cost, boost, card }: { value: number; cost: number; boost: number; card?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <button type="button" className={`${card ? 'card stat' : 'sm-cell'} boostc`} aria-expanded={open} onClick={() => setOpen(!open)} title="Voir le calcul">
      <span className="boostc-ic" aria-hidden="true">🚀</span>
      <span className="boostc-l">Bénéfice après boost</span>
      <strong className={`boostc-v num ${value < 0 ? 'is-neg' : ''}`}>{fmtAr(value)}</strong>
      {open && <span className="boostc-f">CA − prix d’achat ({fmtAr(cost)}) − boost ({fmtAr(boost)})</span>}
    </button>
  );
}
const ACCOUNT_OF: Record<PayMethod, AccountId> = { cash: 'cash', mvola: 'mvola', orange: 'orange', airtel: 'airtel', card: 'card' };
/** Trésorerie avec sa propre période (Aujourd'hui par défaut) : le chiffre d'affaires de la période réparti selon
 *  où se trouve l'argent (compte de la boutique, chez le livreur, pas encore payé). Total = CA : une commande
 *  annulée ou retournée disparaît d'elle-même. */
function TreasuryDay() {
  const today = todayYmd(); const [per, setPer] = useState<Period>(() => defaultPeriod('today')); const [info, setInfo] = useState(false); const [showExp, setShowExp] = useState(false);
  const from = per.from ?? '2000-01-01', to = per.to ?? today; const orders = useTable<Order>('orders'); const moves = useTable('cashMoves');
  const sets = useTable('courierSettlements');
  // Sorties (dépenses) de la période, compte par compte.
  const outBy = useMemo(() => {
    const b = new Map<AccountId, number>();
    for (const m of moves as CashMove[]) if (m.type === 'expense' && dayOf(m.at) >= from && dayOf(m.at) <= to) b.set(m.account, (b.get(m.account) ?? 0) - m.amount);
    return b;
  }, [from, to, moves]);
  const exp = [...outBy.values()].reduce((t, v) => t + v, 0);
  const [showOut, setShowOut] = useState(false);
  const { rows, due, rest, ca } = useMemo(() => {
    // Chiffre d'affaires de la période, commande par commande (annulations et retours déjà déduits).
    const byOrder = new Map<string, { o: Order; r: number; day: string }>();
    for (const l of salesLedger(from, to)) { const x = byOrder.get(l.order.id) ?? { o: l.order, r: 0, day: l.day }; x.r += l.amount; if (l.kind === 'sale' && l.day < x.day) x.day = l.day; byOrder.set(l.order.id, x); }
    // Même règle que « Situation par page » : l'argent reçu (jour de la vente, puis 1er et 2ème paiement), plafonné
    // à la valeur des articles ; les espèces encore chez le livreur ne sont pas reçues.
    const m = new Map<AccountId, number>(); let due = 0, rest = 0, ca = 0;
    const add = (k: AccountId, v: number) => m.set(k, (m.get(k) ?? 0) + v);
    for (const { o, r, day } of byOrder.values()) {
      ca += r;
      if (r <= 0.5) continue;
      const same: Partial<Record<PayMethod, number>> = {}, p1: Partial<Record<PayMethod, number>> = {}, p2: Partial<Record<PayMethod, number>> = {};
      const p1Day = firstPayDay(day);
      for (const pay of o.payments || []) {
        const d = payDay(o, pay); if (!d) continue;
        const b = d <= day ? same : d <= p1Day ? p1 : p2; b[pay.method] = (b[pay.method] ?? 0) + pay.amount;
      }
      const tot = (b: Partial<Record<PayMethod, number>>) => Object.values(b).reduce((t, x) => t + (x ?? 0), 0);
      const pos = (b: Partial<Record<PayMethod, number>>) => Object.values(b).reduce((t, x) => t + Math.max(0, x ?? 0), 0);
      const sameTot = Math.max(0, tot(same)), l1 = tot(p1), l2 = tot(p2);
      const counted = Math.max(0, Math.min(sameTot + l1 + l2, r));
      const tS = Math.min(sameTot, counted), t1 = Math.min(Math.max(0, l1), counted - tS), t2 = Math.max(0, counted - tS - t1);
      for (const [b, t] of [[same, tS], [p1, t1], [p2, t2]] as const) { const ps = pos(b); if (ps) for (const k of Object.keys(b) as PayMethod[]) add(ACCOUNT_OF[k], (t * Math.max(0, b[k] ?? 0)) / ps); }
      const left = r - counted;
      if (left > 0.5) { if (o.courierId && o.dispatchedAt && !o.courierSettledAt && !isPickupZone(o.zoneId)) due += left; else rest += left; }
    }
    const rows = (['cash', 'mvola', 'orange', 'airtel', 'card', 'bank'] as AccountId[])
      .filter((a) => ['cash', 'mvola', 'orange', 'airtel'].includes(a) || m.get(a))
      .map((a) => ({ a, v: m.get(a) ?? 0 }));
    return { rows, due, rest, ca };
  }, [from, to, orders, moves, sets]);
  return (
    <div className="card trz">
      <div className="trz-head">
        <h2>Trésorerie</h2>
        <PeriodPicker value={per} onChange={setPer} idp="tr" />
      </div>
      <ul className={`trz-list ${showOut ? 'trz-3' : ''}`}>
        {showOut && <li className="trz-hd"><i /><span /><em>Entré</em><em>Sorti</em><em>Reste</em></li>}
        {rows.map((r) => {
          const o = outBy.get(r.a) ?? 0;
          return showOut
            ? <li key={r.a}><i className={`trz-dot trz-${r.a}`} /><span>{({ cash: 'Espèces', orange: 'Orange', airtel: 'Airtel' } as Partial<Record<AccountId, string>>)[r.a] ?? ACCOUNTS[r.a]}</span><b className="num">{fmtAr(r.v)}</b><b className="num neg">{o ? `− ${fmtAr(o)}` : '—'}</b><b className={`num trz-rst ${r.v - o < 0 ? 'neg' : ''}`}>{fmtAr(r.v - o)}</b></li>
            : <li key={r.a}><i className={`trz-dot trz-${r.a}`} /><span>{ACCOUNTS[r.a]}</span><b className={`num ${r.v < 0 ? 'neg' : ''}`}>{fmtAr(r.v)}</b></li>;
        })}
        <li className="trz-due" onClick={() => setInfo(!info)} style={{ cursor: 'pointer' }} title="Afficher l’explication"><i className="trz-dot trz-due-dot" /><span>À verser par les livreurs <em className="trz-i">ⓘ</em>{info && <small>commandes {from === to && to === today ? 'du jour' : 'de la période'} pas encore versées</small>}</span><b className="num">{fmtAr(due)}</b></li>
        {Math.round(rest) !== 0 && <li><i className="trz-dot trz-rest" /><span>Pas encore payé par le client</span><b className="num">{fmtAr(rest)}</b></li>}
      </ul>
      <div className="trz-total"><span>TOTAL</span><b className="num">{fmtAr(ca)}</b></div>
      <button type="button" className="trz-exp" aria-expanded={showOut} onClick={() => setShowOut(!showOut)} title="Voir les sorties par compte"><span>− Dépenses <em className="trz-i">{showOut ? '▴' : '▾'}</em></span><b className="num">{exp ? `− ${fmtAr(exp)}` : fmtAr(0)}</b></button>
      {showOut && <button type="button" className="link-btn small" style={{ alignSelf: 'flex-start' }} onClick={() => setShowExp(true)}>Voir le détail des dépenses ›</button>}
      <div className={`trz-net ${ca - exp < 0 ? 'is-neg' : ''}`}><span>RESTE</span><b className="num">{fmtAr(ca - exp)}</b></div>
      {showExp && <ExpenseList from={from} to={to} label={from === to ? (to === today ? "aujourd’hui" : new Date(`${to}T12:00:00`).toLocaleDateString("fr-FR", { day: "numeric", month: "long" })) : `du ${from.split("-").reverse().join("/")} au ${to.split("-").reverse().join("/")}`} onClose={() => setShowExp(false)} />}
      <a className="small trz-link" href="#/tresorerie">Voir la trésorerie ›</a>
    </div>
  );
}

/** Semaine dernière / cette semaine, jour par jour (lundi → samedi, dimanche s'il y a eu des ventes) : bénéfice brut
 *  (ou chiffre d'affaires sans accès aux coûts). Toujours affiché, quelle que soit la période choisie en haut. */
function WeekCompare({ cost }: { cost: boolean }) {
  const orders = useTable<Order>('orders'); const moves = useTable('cashMoves');
  const today = todayYmd(), mon = mondayOf(today), prevMon = addDays(mon, -7);
  const { pairs, curTot, prevSame, prevTot } = useMemo(() => {
    const pts = series(salesLedger(prevMon, addDays(mon, 6)), prevMon, addDays(mon, 6), 'day');
    const val = (p: (typeof pts)[number]) => (cost ? p.gross : p.revenue);
    const byDay = new Map(pts.map((p) => [p.key, val(p)]));
    const pairs: Pair[] = [];
    let curTot = 0, prevSame = 0, prevTot = 0;
    for (let i = 0; i < 7; i++) {
      const dc = addDays(mon, i), dp = addDays(prevMon, i);
      const a = byDay.get(dp) ?? 0, b = dc <= today ? byDay.get(dc) ?? 0 : undefined;
      prevTot += a; if (dc <= today) { prevSame += a; curTot += b ?? 0; }
      if (i === 6 && !a && !b) continue; // dimanche sans vente
      const d = new Date(`${dc}T12:00:00`);
      pairs.push({ key: dc, label: d.toLocaleDateString('fr-FR', { weekday: 'short' }).replace('.', ''), long: d.toLocaleDateString('fr-FR', { weekday: 'long' }), a, b });
    }
    return { pairs, curTot, prevSame, prevTot };
  }, [today, orders, moves, cost]);
  const [showSum, setShowSum] = useState(false);
  const diff = curTot - prevSame, pct = prevSame ? Math.round((diff / Math.abs(prevSame)) * 100) : null;
  return (
    <div className="card stack-s">
      <div className="row-between" style={{ gap: 10 }}><h2>{cost ? 'Bénéfice brut' : "Chiffre d'affaires"} : cette semaine / semaine dernière</h2><button type="button" className="btn btn-ghost cmp-toggle" aria-expanded={showSum} onClick={() => setShowSum(!showSum)}>{showSum ? 'Masquer ▴' : 'Détails ▾'}</button></div>
      {showSum && <div className="cmp-cases">
        <div className="cmp-case is-cur"><span>Cette semaine</span><strong className="num">{fmtAr(curTot)}</strong><small>jusqu’à aujourd’hui</small></div>
        <div className="cmp-case is-prev"><span>Semaine dernière</span><strong className="num">{fmtAr(prevSame)}</strong><small>mêmes jours</small></div>
        <div className={`cmp-case ${diff >= 0 ? 'is-up' : 'is-down'}`}><span>Écart</span><strong className="num">{diff >= 0 ? '▲' : '▼'} {fmtAr(Math.abs(diff))}</strong><small>{pct != null ? `${diff >= 0 ? '+' : '−'}${Math.abs(pct)} %` : '—'}</small></div>
        <div className="cmp-case is-full"><span>Semaine dernière entière</span><strong className="num">{fmtAr(prevTot)}</strong><small>lundi → dimanche</small></div>
      </div>}
      <CompareChart title="Cette semaine et semaine dernière" pairs={pairs} format={fmtAr} aLabel="Semaine dernière" bLabel="Cette semaine" />
    </div>
  );
}

/** Récapitulatif livreurs de la période choisie en haut : colis livrés et frais gagnés (mêmes chiffres que Récapitulatifs → Synthèse). */
function CourierRecap() {
  const [open, setOpen] = useState(false);
  const orders = useTable<Order>('orders'); const couriers = useTable('couriers'); const settles = useTable('courierSettlements');
  const [period] = usePeriod();
  const to = period.to ?? todayYmd();
  // Au plus 92 jours (jusqu'à la date de fin) pour rester rapide sur « Toute la période ».
  const from0 = period.from ?? addDays(to, -91);
  const from = from0 < addDays(to, -91) ? addDays(to, -91) : from0;
  const rows = useMemo(() => {
    const m = new Map<string, { id: string; name: string; count: number; fees: number; value: number; returns: number }>();
    for (let d = from; d <= to; d = addDays(d, 1)) for (const c of daySynthesis(d).couriers) {
      const r = m.get(c.id) ?? { id: c.id, name: c.name, count: 0, fees: 0, value: 0, returns: 0 };
      r.count += c.count; r.fees += c.feesCash + c.feesMvola; r.value += c.avec; r.returns += c.returns; m.set(c.id, r);
    }
    // Colis emportés dans la journée (sans attendre le retour du livreur) ; une commande annulée ou refusée ne compte plus.
    for (const o of orders) {
      if (!o.dispatchedAt || isWalkIn(o) || isPickupZone(o.zoneId) || (o.status !== 'cancelled' && o.status !== 'refused')) continue;
      const d = dayOf(o.dispatchedAt); const r = m.get(o.courierId || '');
      if (d >= from && d <= to && r) r.count--;
    }
    return [...m.values()].sort((a, b) => b.count - a.count || b.fees - a.fees);
  }, [from, to, orders, couriers, settles]);
  const tot = rows.reduce((t, r) => ({ count: t.count + r.count, fees: t.fees + r.fees, value: t.value + r.value }), { count: 0, fees: 0, value: 0 });
  return (
    <>
      <h2 className="dash-title">Livreurs</h2>
      {rows.length === 0 ? <p className="card small muted">Aucune livraison sur la période choisie en haut (Résumé).</p> : (
        <div className="cr-strip">
          {rows.map((r, i) => <div key={r.id} className={`cr-chip ${i === 0 ? 'cr-top' : ''}`}>{i === 0 && <span className="cr-crown" title="Meilleur livreur" aria-label="Meilleur livreur">🏆</span>}<span className="cr-name">{r.name}</span><span className="cr-count num">{r.count} <small>livr.</small></span><strong className="cr-fee num">{fmtAr(r.fees)}</strong></div>)}
          <button type="button" className="cr-chip cr-total" title="Voir tous les livreurs" onClick={() => setOpen(true)}><span className="cr-name">Total ›</span><span className="cr-count num">{tot.count} <small>livr.</small></span><strong className="cr-fee num">{fmtAr(tot.fees)}</strong></button>
        </div>
      )}
      {open && <Modal title="Livreurs" onClose={() => setOpen(false)} wide>
        <div className="table-wrap"><table className="table">
          <thead><tr><th>Livreur</th><th className="t-num">Livraisons</th><th className="t-num">Frais gagnés</th><th className="t-num">Montant des commandes<div className="fee-sub">sans frais, après retours</div></th></tr></thead>
          <tbody>{rows.map((r) => <tr key={r.id}><td><strong>{r.name}</strong>{r.returns ? <div className="small muted">{r.returns} avec retour</div> : null}</td><td className="t-num num"><strong>{r.count}</strong></td><td className="t-num num"><strong>{fmtAr(r.fees)}</strong></td><td className="t-num num">{fmtAr(r.value)}</td></tr>)}</tbody>
          <tfoot><tr className="t-total"><td>Total</td><td className="t-num">{tot.count}</td><td className="t-num">{fmtAr(tot.fees)}</td><td className="t-num">{fmtAr(tot.value)}</td></tr></tfoot>
        </table></div>
        <p className="small"><a href="#/recapitulatif" onClick={() => setOpen(false)}>Voir le récapitulatif complet ›</a></p>
      </Modal>}
    </>
  );
}

/** Détail des dépenses de la période (mêmes lignes que le total « Dépenses » du résumé). */
function ExpenseList({ from, to, label, onClose }: { from: string; to: string; label: string; onClose: () => void }) {
  const moves = useTable<CashMove>('cashMoves'); const cats = useTable<FinanceCategory>('financeCategories');
  const catName = new Map(cats.map((c) => [c.id, c.name]));
  const list = moves.filter((m) => m.type === 'expense' && dayOf(m.at) >= from && dayOf(m.at) <= to).sort((a, b) => b.at.localeCompare(a.at));
  const total = list.reduce((t, m) => t - m.amount, 0);
  const multiDay = from !== to;
  return (
    <Modal title={`Dépenses · ${label}`} onClose={onClose} wide>
      {list.length === 0 ? <p className="muted">Aucune dépense sur cette période.</p> : (
        <div className="table-wrap"><table className="table">
          <thead><tr><th>{multiDay ? 'Date' : 'Heure'}</th><th>Dépense</th><th>Compte</th><th>Par</th><th className="t-num">Montant</th></tr></thead>
          <tbody>{list.map((m) => <tr key={m.id}>
            <td className="nowrap">{new Date(m.at).toLocaleString('fr-FR', multiDay ? { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' })}</td>
            <td><strong>{m.label || (m.categoryId && catName.get(m.categoryId)) || 'Dépense'}</strong>{m.label && m.categoryId && catName.get(m.categoryId) ? <div className="small muted">{catName.get(m.categoryId)}</div> : null}{m.note ? <div className="small muted">{m.note}</div> : null}</td>
            <td>{ACCOUNTS[m.account] ?? m.account}</td>
            <td className="small muted">{m.userName ?? ''}</td>
            <td className="t-num">{fmtAr(-m.amount)}</td>
          </tr>)}</tbody>
          <tfoot><tr className="t-total"><td colSpan={4}>Total ({list.length})</td><td className="t-num">{fmtAr(total)}</td></tr></tfoot>
        </table></div>
      )}
      <p className="small"><a href="#/depenses" onClick={onClose}>Ouvrir la page Dépenses ›</a></p>
    </Modal>
  );
}

/** Vendeur : ses propres ventes de la période (sans les marges). */
function SellerBoard({ name }: { name: string }) {
  const orders = useTable<Order>('orders');
  const scope = useMyScope();
  const [period, setPeriod] = usePeriod();
  const from = period.from ?? '2000-01-01', to = period.to ?? todayYmd();
  // Vendeur limité à ses pages : ventes de ses pages (quel que soit celui qui a saisi) ; sinon ses propres saisies.
  const lines = useMemo(() => salesLedger(from, to).filter((l) => (scope.strict ? scope.page(rootOf(l.categoryId)) : l.userName === name)), [from, to, orders, name, scope.strict, scope.pages.join()]);
  const k = kpis(lines);
  const pts = series(lines, from, to, bucketFor(from, to));
  return (
    <>
      {/* Le responsable a déjà la période dans le Résumé (même période partagée). */}
      {useMe().roleId !== 'role-manager' && <div className="card"><PeriodPicker value={period} onChange={setPeriod} /></div>}
      <div className="stat-grid">
        <div className="card stat"><span className="small muted">{scope.strict ? 'Ventes de mes pages' : 'Mes ventes'}</span><strong className="stat-value num">{k.orders}</strong><span className="small muted">{k.shopOrders} sur place · {k.onlineOrders} en ligne</span></div>
        <div className="card stat"><span className="small muted">Montant vendu</span><strong className="stat-value num">{fmtAr(k.revenue)}</strong></div>
        <div className="card stat"><span className="small muted">Pièces</span><strong className="stat-value num">{k.pieces}</strong></div>
      </div>
      <SituationCard from={from} to={to} />
      {lines.length > 0 && <div className="card stack-s"><h2>Mes ventes dans le temps</h2><BarChart title="Mes ventes" bars={pts.map((p) => ({ key: p.key, label: p.label, long: p.long, value: p.revenue, extra: `${p.orders} vente(s)` }))} format={fmtAr} /></div>}
    </>
  );
}

/**
 * Situation par page : ventes, espèces, MVola, Orange Money, Airtel Money, reste à payer, annulations, échanges,
 * reports. Vendeur limité à ses pages : seulement ses pages ; gérant : toutes les pages et le total.
 */
function SituationCard({ from: f, to: t, foldable }: { from?: string; to?: string; foldable?: boolean }) {
  // Super admin (accueil) : fermée par défaut, on clique pour l'ouvrir.
  const [shown, setShown] = useState(!foldable);
  const ords = useTable<Order>('orders'); useTable('categories');
  const scope = useMyScope();
  const [own, setOwn] = usePeriod();
  const from = f ?? own.from ?? '2000-01-01', to = t ?? own.to ?? todayYmd();
  const sit = useMemo(() => situation(from, to, scope.strict ? scope.pages : undefined), [from, to, scope.strict, scope.pages.join(), ords]);
  const T = sit.total;
  // Un 1er / 2ème paiement en MVola, Orange Money, Airtel ou carte s'ajoute au total de ce moyen ; les cases
  // 1er / 2ème paiement ne gardent que les espèces. Chaque montant n'est compté qu'une fois.
  const mob = (r: PageSit, m: PayMethod) => (r.pay[m] || 0) + r.later[m].l1 + r.later[m].l2;
  // Détail d'un total MVola / Orange Money… d'une page (clic sur la case du tableau) : jour de la vente, 1er, 2ème paiement.
  const [detail, setDetail] = useState('');
  const mobileStat = (m: PayMethod, label: string, extra?: string) => <div className="card stat"><span className="small muted">{label}</span><strong className="stat-value num">{fmtAr(mob(T, m))}</strong>{extra && <span className="small muted">{extra}</span>}</div>;
  const cols: { k: string; l: string; v: (r: PageSit) => number; pm?: PayMethod; money?: boolean; n?: (r: PageSit) => number; cls?: string; strong?: boolean; minus?: boolean }[] = [
    { k: 'gross', l: 'Total commandes', v: (r) => r.gross, money: true },
    { k: 'cancel', l: 'Annulé', v: (r) => r.cancelled, money: true, n: (r) => r.cancelledN, minus: true },
    { k: 'rep', l: 'Reporté', v: (r) => r.reported, money: true, n: (r) => r.reportedN, minus: true },
    { k: 'sales', l: 'Ventes', v: (r) => r.sales, money: true, strong: true },
    { k: 'cash', l: 'Espèces', v: (r) => r.pay.cash, money: true },
    { k: 'mvola', l: 'MVola', v: (r) => mob(r, 'mvola'), pm: 'mvola', money: true },
    { k: 'orange', l: 'Orange Money', v: (r) => mob(r, 'orange'), pm: 'orange', money: true },
    { k: 'airtel', l: 'Airtel Money', v: (r) => mob(r, 'airtel'), pm: 'airtel', money: true },
    ...(Math.round(mob(T, 'card')) ? [{ k: 'card', l: 'Carte (site web)', v: (r: PageSit) => mob(r, 'card'), pm: 'card' as PayMethod, money: true }] : []),
    { k: 'l1', l: '1er paiement du reste (espèces)', v: (r) => r.later.cash.l1, money: true },
    { k: 'l2', l: '2ème paiement du reste (espèces)', v: (r) => r.later.cash.l2, money: true },
    { k: 'rest', l: 'Reste à payer', v: (r) => r.rest, money: true, n: (r) => r.restN, cls: 'neg' },
    { k: 'exch', l: 'dont échange', v: (r) => r.exchange, money: true, n: (r) => r.exchangeN },
  ];
  const sub = (c: (typeof cols)[number], r: PageSit) => c.k === 'sales' ? `${fmtNum(r.qty)} produit(s)` : c.n ? `${c.n(r)} commande(s)` : '';
  const cell = (c: (typeof cols)[number], r: PageSit) => {
    const v = c.v(r);
    if (c.pm && v) {
      const m = c.pm, key = `${r.id}:${m}`, open = detail === key;
      return <td key={c.k} className={`t-num sit-k-${c.k} sit-c-${grp(c.k)}`}><button type="button" className="link-btn num" style={{ padding: 0, font: 'inherit' }} aria-expanded={open} title="Voir le détail" onClick={() => setDetail(open ? '' : key)}>{fmtAr(v)}</button>
        {open ? <div className="small" style={{ whiteSpace: 'nowrap' }}>Jour de la vente : {fmtAr(r.pay[m] || 0)}<br />1er paiement {c.l} : {fmtAr(r.later[m].l1)}<br />2ème paiement {c.l} : {fmtAr(r.later[m].l2)}<br /><strong>Total : {fmtAr(v)}</strong></div> : null}</td>;
    }
    return <td key={c.k} className={`t-num sit-k-${c.k} sit-c-${grp(c.k)} ${v && c.cls ? c.cls : ''} ${c.strong ? 'sit-strong' : ''}`}>{v ? <>{c.minus ? '− ' : ''}{c.money ? fmtAr(v) : fmtNum(v)}</> : <span className="muted">—</span>}{v && sub(c, r) ? <div className="small muted">{sub(c, r)}</div> : null}</td>;
  };
  // Présentation du tableau : puces de couleur par moyen de paiement.
  const grp = (k: string) => ['gross', 'cancel', 'rep'].includes(k) ? 'cmd' : k === 'sales' ? 'sales' : ['rest', 'exch'].includes(k) ? 'rest' : 'paid';
  const CHIP: Record<string, string> = { cash: 'bw-cash', mvola: 'bw-mvola', orange: 'bw-orange', airtel: 'sit-airtel', card: 'sit-card' };
  // « Sans page » : clic → commandes concernées et articles sans page (à rattacher à une page dans Produits).
  const [noPageOpen, setNoPageOpen] = useState(false);
  const noPage = useMemo(() => {
    if (!noPageOpen) return [];
    const m = new Map<string, { o: Order; items: Map<string, { name: string; qty: number; amount: number }> }>();
    for (const l of salesLedger(from, to)) {
      if (rootOf(l.categoryId) || l.kind !== 'sale') continue;
      const e = m.get(l.order.id) ?? { o: l.order, items: new Map() }; m.set(l.order.id, e);
      const it = e.items.get(l.productId) ?? { name: productLabel(l.productId).label, qty: 0, amount: 0 }; it.qty += l.qty; it.amount += l.amount; e.items.set(l.productId, it);
    }
    return [...m.values()];
  }, [noPageOpen, from, to, ords]);
  const pageCell = (r: PageSit, label?: string) => <th scope="row" className="sit-page">{r.id === '_' && !label
    ? <button type="button" className="link-btn sit-name sit-nopage" aria-expanded={noPageOpen} title="Voir les commandes sans page" onClick={() => setNoPageOpen(!noPageOpen)}>{r.name} {noPageOpen ? '▴' : '▾'}</button>
    : <span className="sit-name">{label ?? r.name}</span>}</th>;
  return (
    <div className="card card-flush situation-card">
      <div className="card-pad stack-s">
        <div className="row-between"><h2>{scope.strict ? 'Situation de mes pages' : 'Situation par page'}</h2>{shown && !f && <PeriodPicker value={own} onChange={setOwn} />}{foldable && <button type="button" className="btn btn-ghost sit-fold" aria-expanded={shown} onClick={() => setShown(!shown)}>{shown ? "Masquer ▴" : "📊 Afficher ▾"}</button>}</div>
        {shown && <>
        <div className="stat-grid sit-kpis">
          <div className="card stat"><span className="small muted">Total commandes</span><strong className="stat-value num">{fmtAr(T.gross)}</strong><span className="small muted">ventes + annulé + reporté</span></div>
          <a className="card stat" href="#/commandes/annulees" style={{ textDecoration: 'none', color: 'inherit' }}><span className="small muted">− Annulé</span><strong className="stat-value num">{fmtAr(T.cancelled)}</strong><span className="small muted">{T.cancelledN} commande(s)</span></a>
          <a className="card stat" href="#/commandes/attente" style={{ textDecoration: 'none', color: 'inherit' }}><span className="small muted">− Reporté</span><strong className="stat-value num">{fmtAr(T.reported)}</strong><span className="small muted">{T.reportedN} commande(s), passées à leur nouvelle date</span></a>
          <div className="card stat stat-strong"><span className="small muted">= Ventes</span><strong className="stat-value num">{fmtAr(T.sales)}</strong><span className="small muted">{fmtNum(T.qty)} produit(s) · {T.orders} vente(s){T.exchange ? ` · dont échange ${fmtAr(T.exchange)}` : ''}</span></div>
          <div className="card stat"><span className="small muted">Espèces</span><strong className="stat-value num">{fmtAr(T.pay.cash)}</strong><span className="small muted">payé le jour de la vente</span></div>
          {mobileStat('mvola', 'MVola')}
          {mobileStat('orange', 'Orange Money')}
          {mobileStat('airtel', 'Airtel Money')}
          {Math.round(mob(T, 'card')) ? mobileStat('card', 'Carte bancaire (site web)', 'payé en ligne (Stripe)') : null}
          <div className="card stat"><span className="small muted">1er paiement du reste</span><strong className="stat-value num">{fmtAr(T.later.cash.l1)}</strong><span className="small muted">en espèces, payé le jour de travail suivant</span></div>
          <div className="card stat"><span className="small muted">2ème paiement du reste</span><strong className="stat-value num">{fmtAr(T.later.cash.l2)}</strong><span className="small muted">en espèces, payé les jours d’après</span></div>
          <a className="card stat" href="#/commandes/terminees" style={{ textDecoration: 'none', color: 'inherit' }}><span className="small muted">Reste à payer</span><strong className={`stat-value num ${T.rest ? 'neg' : ''}`}>{fmtAr(T.rest)}</strong><span className="small muted">{T.restN} commande(s)</span></a>
        </div>
        <details className="sit-help"><summary className="small">ⓘ Explication des calculs</summary>
          <p className="small muted" style={{ margin: '6px 0 0' }}>Total commandes − annulé − reporté = <strong>ventes</strong> ; ventes = espèces (payées le jour de la vente) + MVola + Orange Money + Airtel Money + 1er paiement du reste + <strong>2ème paiement du reste</strong> + reste à payer.<br />Un 1er ou 2ème paiement fait en MVola ou Orange Money s’ajoute au total MVola ou Orange Money (cliquez sur le montant d’une page dans le tableau pour le détail) ; les cases 1er / 2ème paiement ne gardent que les espèces. Un paiement mixte est réparti entre ses moyens.<br />Le <strong>reste impayé</strong> après le <strong>1er paiement</strong> passe automatiquement au <strong>2ème paiement</strong> quand il est réglé les jours d’après (il n’apparaît plus séparément en « reste impayé » mais est comptabilisé dans le 2ème paiement). Le 1er paiement est le jour de travail suivant la vente (le dimanche n’est pas travaillé : vente du samedi → 1er paiement le lundi).<br />Une livraison reportée passe à sa nouvelle date ; un échange pris par le client compte dans les ventes, un échange non pris est retiré.<br />Une commande avec des articles de plusieurs pages est répartie selon la valeur de chaque page.</p>
        </details>
        </>}
      </div>
      {!shown ? null : sit.rows.length === 0 ? <p className="card-pad small muted">Aucune activité sur cette période.</p> : (
        <div className="table-wrap sit-wrap"><table className="bw-table sit-table sit-modern">
          <thead>
            <tr><th>Page</th>{cols.map((c) => <th key={c.k} className={`sit-h sit-h-${c.k}`}>{CHIP[c.k] ? <span className={`bw-chip sit-chip ${CHIP[c.k]}`}>{c.l}</span> : c.l}</th>)}</tr>
          </thead>
          <tbody>{sit.rows.map((r) => <tr key={r.id}>{pageCell(r)}{cols.map((c) => cell(c, r))}</tr>)}</tbody>
          {sit.rows.length > 1 && <tfoot><tr className="t-total">{pageCell(T, scope.strict ? 'Total de mes pages' : 'Total')}{cols.map((c) => cell(c, T))}</tr></tfoot>}
        </table></div>
      )}
      {shown && noPageOpen && (
        <div className="card-pad stack-s nopage-box">
          <p className="small"><strong>Sans page</strong> : articles dont le produit n’a pas de page (catégorie) ou a été supprimé. Ouvrez le produit dans <a href="#/produits">Produits</a> et choisissez sa page : la vente passera toute seule sur cette page.</p>
          {noPage.length === 0 ? <p className="small muted">Aucune commande sans page sur cette période.</p> : <ul className="list">{noPage.map(({ o, items }) => (
            <li key={o.id} className="stack-s"><ul className="list"><OrderRow o={o} /></ul>
              <p className="small nopage-items">{[...items.values()].map((it) => `${it.name} × ${it.qty} (${fmtAr(it.amount)})`).join(' · ')}</p></li>
          ))}</ul>}
        </div>
      )}
    </div>
  );
}

/** 2. État des commandes : à suivre, enregistrées, en attente, en livraison, argent à rendre par les livreurs. */
function OrdersState() {
  const can = useCan();
  const orders = useTable<Order>('orders');
  const prospects = useTable<Prospect>('prospects');
  const couriers = useTable<Courier>('couriers');
  useTable('courierSettlements'); useTable('cashMoves');
  const scope = useMyScope();
  const follow = prospects.filter((p) => p.status === 'open' && scope.mine({ createdBy: p.ownerId, createdByName: p.ownerName }) && bucketOf(p) !== 'later').length;
  const n = (sts: string[]) => orders.filter((o) => sts.includes(o.status) && !isWalkIn(o) && scope.mine(o)).length;
  const due = couriers.reduce((t, c) => t + Math.max(0, courierBalance(c.id).due), 0);
  const tiles: { label: string; value: string; href: string; hot?: boolean }[] = [
    { label: 'Clients à relancer', value: String(follow), href: '#/commandes/suivre', hot: follow > 0 },
    { label: 'Enregistrées', value: String(n(['new', 'confirmed'])), href: '#/commandes/enregistrees' },
    { label: 'En attente de livraison', value: String(n(['ready'])), href: '#/commandes/attente' },
    { label: 'En livraison', value: String(n(['out'])), href: '#/commandes/livraison' },
    ...(can('deliveries.menu') ? [{ label: 'À rendre par les livreurs', value: fmtAr(due), href: '#/livraisons/retour' }] : []),
  ];
  return (
    <>
      <h2 className="dash-title">Commandes</h2>
      <div className="stat-grid">
        {tiles.map((t) => (
          <a key={t.label} className={`card stat ${t.hot ? 'stat-hot' : ''}`} href={t.href} style={{ textDecoration: 'none', color: 'inherit' }}>
            <span className="muted small">{t.label}</span><span className="stat-value num">{t.value}</span>
          </a>
        ))}
      </div>
    </>
  );
}

/** 3. Dernières ventes et commandes. */
function RecentActivity() {
  const orders = useTable<Order>('orders');
  const scope = useMyScope();
  const last = [...orders].filter((o) => scope.mine(o)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 6);
  if (!last.length) return null;
  return (
    <div className="card card-flush">
      <div className="card-pad row-between"><h2>Dernières ventes et commandes</h2><a className="btn btn-ghost" href="#/commandes">Tout voir</a></div>
      <ul className="list">{last.map((o) => <OrderRow key={o.id} o={o} />)}</ul>
    </div>
  );
}

/** Stock final : pièces en stock maintenant, par page et au total (toutes les pages). */
function StockTotal() {
  const can = useCan(); const cost = can('costs.view');
  useTable('variants'); useTable('stockMoves'); useTable('products'); useTable('categories'); useTable('orders');
  const scope = useMyScope();
  const rows = stockByPage((id) => scope.page(id));
  const tot = rows.reduce((t, r) => ({ pieces: t.pieces + r.pieces, value: t.value + r.value, retail: t.retail + r.retail, refs: t.refs + r.refs }), { pieces: 0, value: 0, retail: 0, refs: 0 });
  return (
    <div className="card card-flush">
      <div className="card-pad row-between">
        <div><h2>Stock final</h2><p className="small muted" style={{ margin: 0 }}>{scope.on ? `Vos pages (${scope.names})` : 'Toutes les pages'} · maintenant</p></div>
        <div style={{ textAlign: 'right' }}><strong className="stat-value num">{fmtNum(tot.pieces)} pcs</strong><div className="small muted">{fmtAr(tot.retail)} au prix de vente</div></div>
      </div>
      {rows.length === 0 ? <p className="card-pad small muted">Aucun article en stock.</p> : (
        <div className="table-wrap"><table className="table"><thead><tr><th>Page</th><th className="t-num">Pièces</th><th className="t-num">Variantes</th>{cost && <th className="t-num">Valeur (coût)</th>}<th className="t-num">Valeur (prix de vente)</th></tr></thead>
          <tbody>{rows.map((r) => <tr key={r.pageId || '_'}><td><strong>{r.label}</strong></td><td className="t-num">{fmtNum(r.pieces)}</td><td className="t-num">{fmtNum(r.refs)}</td>{cost && <td className="t-num">{fmtAr(r.value)}</td>}<td className="t-num">{fmtAr(r.retail)}</td></tr>)}</tbody>
          <tfoot><tr className="t-total"><td>Total</td><td className="t-num">{fmtNum(tot.pieces)}</td><td className="t-num">{fmtNum(tot.refs)}</td>{cost && <td className="t-num">{fmtAr(tot.value)}</td>}<td className="t-num">{fmtAr(tot.retail)}</td></tr></tfoot></table></div>
      )}
    </div>
  );
}

/** 5. Stock faible : articles épuisés ou presque. */
function LowStock() {
  const products = useTable<Product>('products'); useTable('stockMoves'); useTable('variants');
  const scope = useMyScope();
  const low = products.filter((p) => p.active !== false && p.kind !== 'lot' && scope.product(p.id)).map((p) => ({ p, s: productStock(p.id) })).filter((x) => x.s <= (x.p.alertQty ?? 3)).sort((a, b) => a.s - b.s);
  if (!low.length) return null;
  return (
    <div className="card stack-s">
      <div className="row-between"><h2>Stock faible ({low.length})</h2><a className="btn btn-ghost" href="#/stock">Voir le stock</a></div>
      <table className="kv-table"><tbody>{low.slice(0, 6).map(({ p, s }) => <tr key={p.id}><td>{p.name} <span className="muted small">· {p.code}</span></td><td className={s <= 0 ? 'neg' : ''}>{s <= 0 ? 'épuisé' : `${s} pcs`}</td></tr>)}</tbody></table>
      {low.length > 6 && <p className="small muted">… et {low.length - 6} autre(s).</p>}
    </div>
  );
}

/** 4. Meilleures ventes de la période (articles ou pages, triées au choix) et dernières ventes et commandes. */
function BestSellers() {
  const can = useCan();
  const cost = can('costs.view');
  const orders = useTable<Order>('orders'); useTable('variants'); useTable('products'); useTable('categories');
  const [period] = usePeriod();
  const scope = useMyScope();
  const [view, setView] = useState<'articles' | 'pages' | 'dernieres'>('articles');
  const [sort, setSort] = useState<'revenue' | 'qty' | 'gross'>('revenue');
  const from = period.from ?? '2000-01-01', to = period.to ?? todayYmd();
  const lines = useMemo(() => salesLedger(from, to).filter((l) => (scope.strict ? scope.page(rootOf(l.categoryId)) : scope.mine(l.order))), [from, to, orders, scope.on, scope.strict]);
  const groups = (view === 'pages' ? groupBy(lines, (l) => rootOf(l.categoryId) || '_', (k) => ({ label: k === '_' ? 'Sans page' : get<Category>('categories', k)?.name ?? '?' })) : groupBy(lines, (l) => l.productId, productLabel))
    // Meilleures ventes : seulement ce qui s'est vendu sur la période (les retours d'un autre jour donneraient un montant négatif).
    .filter((g) => (g[sort] as number) > 0)
    .sort((a, b) => (b[sort] as number) - (a[sort] as number)).slice(0, 8);
  const max = Math.max(1, ...groups.map((g) => g[sort] as number));
  const last = [...orders].filter((o) => scope.mine(o) && o.status !== 'cancelled').sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 6);
  const fmt = (g: { revenue: number; qty: number; gross: number }) => (sort === 'qty' ? `${g.qty} pcs` : fmtAr(sort === 'gross' ? g.gross : g.revenue));
  return (
    <>
      <h2 className="dash-title">Meilleures ventes</h2>
      <div className="card stack-s">
        <div className="row-between" style={{ gap: 8 }}>
          <Choice label="Voir" value={view} onChange={(v) => setView(v as typeof view)} options={[{ value: 'articles', label: 'Articles' }, { value: 'pages', label: 'Pages' }, { value: 'dernieres', label: 'Dernières commandes' }]} />
          {view !== 'dernieres' && <Choice label="Trier par" value={sort} onChange={(v) => setSort(v as typeof sort)} options={[{ value: 'revenue', label: 'CA' }, { value: 'qty', label: 'Quantité' }, ...(cost ? [{ value: 'gross', label: 'Bénéfice' }] : [])]} />}
        </div>
        {view === 'dernieres' ? (last.length ? <ul className="list">{last.map((o) => <OrderRow key={o.id} o={o} />)}</ul> : <p className="small muted">Aucune commande.</p>)
          : groups.length === 0 ? <p className="small muted">Aucune vente sur la période choisie en haut (Résumé).</p> : (
            <div className="bars">{groups.map((g, i) => (
              <div key={g.key} className="bar-row"><span className="bar-label"><span className="rank">{i + 1}</span> {g.label}{g.sub ? <span className="muted small"> · {g.sub}</span> : null}</span><span className="bar-track"><span className="bar-fill" style={{ width: `${Math.max(2, (Math.abs(g[sort] as number) / max) * 100)}%` }} /></span><strong className="num">{fmt(g)}</strong></div>
            ))}</div>
          )}
      </div>
    </>
  );
}

/** Objectifs de vente (jour, mois) et comparaison avec le même jour de la semaine dernière. */
function SalesExtras() {
  useTable('orders');
  const [period] = usePeriod();
  const goals = targets();
  const isToday = period.key === 'today';
  const last = isToday ? sameDayLastWeek() : null;
  const todayRev = isToday ? kpis(salesLedger(todayYmd(), todayYmd())).revenue : 0;
  const dayName = new Date().toLocaleDateString('fr-FR', { weekday: 'long' });
  if (!goals.length && !last) return null;
  return (
    <div className="card stack-s">
      {last && <p className="small">Comparé à {dayName} dernier ({fmtAr(last.revenue)}) : <Delta cur={todayRev} prev={last.revenue} /></p>}
      {goals.map((g) => (
        <div key={g.label} className="goal">
          <div className="row-between"><strong>{g.label}</strong><span className="num small">{fmtAr(g.done)} / {fmtAr(g.target)} · <strong>{Math.round(g.ratio * 100)} %</strong></span></div>
          <div className="goal-track"><span className={`goal-fill ${g.ratio >= 1 ? 'is-done' : g.behind ? 'is-behind' : ''}`} style={{ width: `${Math.min(100, g.ratio * 100)}%` }} />{g.expected != null && <span className="goal-pace" style={{ left: `${Math.min(100, (g.expected / g.target) * 100)}%` }} title="Rythme à tenir aujourd’hui" />}</div>
          {g.behind ? <p className="small muted">En retard de {fmtAr(g.behind)} sur le rythme du mois (trait vertical = où il faudrait être aujourd’hui).</p> : g.ratio >= 1 ? <p className="small ok-text">Objectif atteint ✓</p> : null}
        </div>
      ))}
      {!goals.length && <p className="small muted">Fixez des objectifs de vente (jour, mois) dans <a href="#/parametres/societe">Paramètres → Société</a> pour suivre votre progression ici.</p>}
    </div>
  );
}

/** À surveiller : anomalies (7 derniers jours), fin de stock prévue, boosts pas rentables (mois en cours). */
function Watchlist() {
  useTable('orders'); useTable('stockMoves'); useTable('payouts'); useTable('boostReadings');
  const t = todayYmd();
  const an = anomalies(addDays(t, -6), t);
  const cov = coverage(14).slice(0, 6);
  const roi = boostRoi(t.slice(0, 8) + '01', t).filter((r) => r.profit < 0);
  if (!an.length && !cov.length && !roi.length) return null;
  return (
    <div className="card stack-s watch">
      <h2><Icon name="alert" /> À surveiller</h2>
      {cov.length > 0 && <div><strong className="small">Bientôt en rupture (au rythme des 30 derniers jours)</strong>
        <table className="kv-table"><tbody>{cov.map((c) => <tr key={c.product.id}><td>{c.product.name} <span className="muted small">· {c.product.code} · {c.stock} pcs, ~{c.perDay.toLocaleString('fr-FR', { maximumFractionDigits: 1 })}/jour</span></td><td className={c.days <= 3 ? 'neg' : ''}>{c.days < 1 ? 'moins d’1 jour' : `~${Math.round(c.days)} jour(s)`}</td></tr>)}</tbody></table></div>}
      {roi.length > 0 && <div><strong className="small">Boosts pas rentables ce mois</strong>
        <table className="kv-table"><tbody>{roi.map((r) => <tr key={r.pageId}><td>{r.name} <span className="muted small">· 1 $ rapporte {fmtAr(r.perUsd)} de CA</span></td><td className="neg">{fmtAr(r.profit)}</td></tr>)}</tbody></table></div>}
      {an.length > 0 && <div><strong className="small">À vérifier (7 derniers jours)</strong>
        <ul className="plain-list small">{an.slice(0, 8).map((a, i) => <li key={i}><a href={a.href}>{a.text}</a></li>)}</ul></div>}
    </div>
  );
}
