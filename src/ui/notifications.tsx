// Notifications à l'écran : petites alertes qui tombent du haut 2 secondes, cloche avec le nombre, et page
// « Notifications » avec la liste complète (actives, reportées, masquées).
// × = « plus tard » : la notification revient après 1 h (urgente), 2 h (importante) ou 5 h (information).
import { useEffect, useState } from 'react';
import { LEVEL_LABEL, SNOOZE_H, hideNotif, hiddenNotifs, snooze, snoozeTomorrow, unhideNotif, unsnooze, useNotifications, notifSig, logNotifs, type Notif, type NotifLog } from '../lib/notify';
import { PeriodPicker, defaultPeriod, inPeriod, type Period } from './period';
import { useMeta } from '../lib/db';
import { PayDue } from '../pages/Expenses';
import { Button, IconButton, PageHead } from './kit';
import { Icon } from './icons';

function useTick() { const [, set] = useState(0); useEffect(() => { const t = setInterval(() => set((x) => x + 1), 60_000); return () => clearInterval(t); }, []); }

/** Texte long coupé, avec « voir plus » / « voir moins ». */
export function Clamp({ text, max = 110, strong }: { text: string; max?: number; strong?: boolean }) {
  const [open, setOpen] = useState(false);
  const long = text.length > max;
  const shown = !long || open ? text : text.slice(0, text.lastIndexOf(' ', max) > max * 0.6 ? text.lastIndexOf(' ', max) : max).trimEnd() + '…';
  const T = strong ? 'strong' : 'span';
  return (
    <T className={strong ? 'notif-title' : 'small notif-text'}>
      {shown}
      {long && <> <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'voir moins' : 'voir plus'}</button></>}
    </T>
  );
}

const when = (iso: string) => {
  const d = new Date(iso); const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString('fr-FR', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
};

function Item({ n, onPay, full }: { n: Notif & { until?: string }; onPay: (n: Notif) => void; full?: boolean }) {
  const [menu, setMenu] = useState(false);
  return (
    <div className={`notif notif-${n.level} ${n.until ? 'is-snoozed' : ''}`}>
      <Icon name={n.level === 'info' ? 'cloud' : n.level === 'urgent' ? 'alert' : 'bell'} />
      <div className="notif-main">
        <Clamp text={n.title} max={full ? 140 : 80} strong />
        {n.text && <Clamp text={n.text} max={full ? 160 : 70} />}
        {n.until && <span className="small muted">Reportée — revient {when(n.until)}</span>}
        {full && menu && !n.until && (
          <div className="row notif-snooze" style={{ gap: 4 }}>
            <Button variant="ghost" className="btn-sm" onClick={() => { snooze(n.id, 1); setMenu(false); }}>Dans 1 h</Button>
            <Button variant="ghost" className="btn-sm" onClick={() => { snooze(n.id, 3); setMenu(false); }}>Dans 3 h</Button>
            <Button variant="ghost" className="btn-sm" onClick={() => { snooze(n.id, 'today'); setMenu(false); }}>Pas aujourd’hui</Button>
            <Button variant="ghost" className="btn-sm" onClick={() => { snoozeTomorrow(n.id); setMenu(false); }}>Demain 8 h</Button>
          </div>
        )}
      </div>
      <div className="notif-actions">
        {n.due && n.due.r.kind === 'expense' && <Button onClick={() => onPay(n)}>Payer</Button>}
        {n.href && <a className="btn btn-ghost" href={n.href}>Ouvrir</a>}
        {n.sticky ? <span className="small muted">Reste affichée jusqu’à vérification</span> : n.until ? <Button variant="quiet" onClick={() => unsnooze(n.id)}>Réafficher</Button> : full ? <>
          <Button variant="ghost" icon="clock" aria-expanded={menu} onClick={() => setMenu(!menu)}>Plus tard</Button>
          <Button variant="danger" icon="trash" onClick={() => hideNotif(n)} title="Masquée tant que le problème reste le même ; réapparaît si un nouveau problème arrive">Ne plus afficher</Button>
        </> : <IconButton icon="x" label={`Fermer (revient dans ${SNOOZE_H[n.level]} h)`} onClick={() => snooze(n.id, SNOOZE_H[n.level])} />}
      </div>
    </div>
  );
}

/** Notifications qui « tombent » : chaque nouvelle notification glisse depuis le haut, reste 3 secondes puis
 *  disparaît. Elle reste ensuite dans la cloche et la page Notifications (historique). Une même notification
 *  ne retombe pas tant que l'app reste ouverte. */
const toasted = new Set<string>();
export function NotifBar() {
  useTick();
  const list = useNotifications().filter((n) => !n.until);
  const key = list.map(notifSig).join('~');
  const [show, setShow] = useState<Notif[]>([]);
  useEffect(() => {
    void logNotifs(list);
    const fresh = list.filter((n) => !toasted.has(notifSig(n)));
    if (!fresh.length) return;
    fresh.forEach((n) => toasted.add(notifSig(n)));
    setShow(fresh.slice(0, 3));
  }, [key]);
  useEffect(() => { if (!show.length) return; const t = setTimeout(() => setShow([]), 3000); return () => clearTimeout(t); }, [show]);
  if (!show.length || location.hash.startsWith('#/notifications')) return null;
  return (
    <div className="notif-toasts" role="status" aria-live="polite">
      {show.map((n) => (
        <a key={n.id} className={`notif-toast notif-${n.level}`} href={n.href ?? '#/notifications'} onClick={() => setShow([])}>
          <Icon name="bell" size={18} />
          <span className="notif-main"><strong>{n.title}</strong>{n.text && <span className="small muted">{n.text}</span>}</span>
        </a>
      ))}
    </div>
  );
}

/** Cloche avec le nombre de notifications actives : ouvre la page Notifications. */
export function NotifBell() {
  useTick();
  const active = useNotifications().filter((n) => !n.until);
  return (
    <a className="bell" href="#/notifications" aria-label={`Notifications (${active.length})`}>
      <Icon name="bell" />{active.length > 0 && <span className={`bell-count ${active.some((n) => n.level === 'urgent') ? 'is-urgent' : ''}`}>{active.length}</span>}
    </a>
  );
}

/** Nombre de notifications actives (pour le menu). */
export function useNotifCount() { return useNotifications().filter((n) => !n.until).length; }

/** Page « Notifications » : consulter, reporter, masquer, réafficher. */
export function NotificationsPage() {
  useTick();
  const all = useNotifications();
  useMeta('notifHidden', {});
  const hidden = Object.entries(hiddenNotifs()).sort((a, b) => b[1].at.localeCompare(a[1].at));
  const active = all.filter((n) => !n.until), later = all.filter((n) => n.until);
  const [pay, setPay] = useState<Notif | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  return (
    <div className="stack">
      <PageHead title="Notifications" subtitle="Un problème réglé disparaît tout seul. « Plus tard » la fait revenir à l’heure choisie. « Ne plus afficher » la masque tant que le problème reste le même : si un nouveau problème apparaît, elle revient."
        actions={active.length > 1 && <Button variant="danger" icon="trash" onClick={async () => { if (confirm(`Masquer les ${active.length} notifications actives ? Elles reviendront seulement en cas de nouveau problème.`)) for (const n of active) await hideNotif(n); }}>Tout masquer</Button>} />
      {active.length === 0 && <div className="card"><p className="muted">Rien à signaler pour l’instant.</p></div>}
      {(['urgent', 'important', 'info'] as const).map((lv) => active.some((n) => n.level === lv) && (
        <div key={lv} className="stack-s"><h3>{LEVEL_LABEL[lv]} <span className="small muted">({active.filter((n) => n.level === lv).length})</span></h3>
          {active.filter((n) => n.level === lv).map((n) => <Item key={n.id} n={n} onPay={setPay} full />)}
        </div>
      ))}
      {later.length > 0 && <div className="stack-s"><h3>Reportées <span className="small muted">({later.length})</span></h3>{later.map((n) => <Item key={n.id} n={n} onPay={setPay} full />)}</div>}
      {hidden.length > 0 && (
        <div className="stack-s">
          <Button variant="quiet" onClick={() => setShowHidden(!showHidden)}>{showHidden ? 'Cacher' : 'Voir'} les notifications masquées ({hidden.length})</Button>
          {showHidden && <ul className="list">{hidden.map(([sig, h]) => (
            <li key={sig} className="list-item"><div className="list-item-main"><p className="list-item-title">{h.title}</p><p className="small muted">Masquée {when(h.at)}</p></div>
              <Button variant="ghost" onClick={() => unhideNotif(sig)}>Réafficher</Button></li>
          ))}</ul>}
        </div>
      )}
      <NotifHistory />
      {pay?.due && <PayDue d={pay.due} onClose={() => setPay(null)} />}
    </div>
  );
}

/** Historique : toutes les notifications reçues sur cet appareil, par période (cette semaine par défaut) + recherche. */
function NotifHistory() {
  const log = useMeta<NotifLog[]>('notifLog', []);
  const [period, setPeriod] = useState<Period>(() => defaultPeriod('week'));
  const [q, setQ] = useState('');
  const words = q.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/\s+/).filter(Boolean);
  const norm = (t: string) => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const rows = log.filter((x) => inPeriod(x.at, period) && words.every((w) => norm(`${x.title} ${x.text ?? ''}`).includes(w)));
  // Regroupées par jour.
  const days = new Map<string, NotifLog[]>();
  for (const x of rows) { const d = new Date(x.at).toLocaleDateString('fr-FR', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' }); if (!days.has(d)) days.set(d, []); days.get(d)!.push(x); }
  return (
    <div className="card stack-s notif-history">
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
        <h2>Historique <span className="small muted">({rows.length})</span></h2>
        <PeriodPicker value={period} onChange={setPeriod} idp="nh" />
      </div>
      <label className="nh-search"><Icon name="search" size={18} /><input type="search" placeholder="Rechercher une notification (ex. boost, stock, sauvegarde…)" value={q} onChange={(e) => setQ(e.target.value)} /></label>
      {rows.length === 0 ? <p className="small muted">Aucune notification {q ? 'trouvée' : 'sur cette période'}.</p> :
        [...days].map(([d, xs]) => (
          <div key={d} className="stack-s">
            <h4 className="nh-day">{d}</h4>
            {xs.map((x) => (
              <a key={x.sig + x.at} className={`nh-item notif-${x.level}`} href={x.href ?? '#/notifications'}>
                <span className="nh-time">{new Date(x.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</span>
                <span className="notif-main"><strong>{x.title}</strong>{x.text && <span className="small muted">{x.text}</span>}</span>
                <span className={`nh-lv nh-lv-${x.level}`}>{LEVEL_LABEL[x.level]}</span>
              </a>
            ))}
          </div>
        ))}
    </div>
  );
}
