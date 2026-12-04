// Synchronisation avec le cloud (Supabase) : envoie les modifications locales,
// récupère celles des autres appareils. Toutes les 15 s, et juste après chaque saisie.
import { useSyncExternalStore } from 'react';
import { all, applyRemote, getMeta, readMetaFresh, outboxClear, outboxCount, outboxEntries, getRaw, save, setMeta, setWriteHook, type BaseRecord, type SyncConflictLog, type TableName } from './db';

export interface CloudConfig {
  url: string;
  anonKey: string;
  email: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
}
export type SyncState = 'off' | 'offline' | 'syncing' | 'ok' | 'error';
export interface SyncStatus { state: SyncState; pending: number; lastSync?: string; error?: string; /** Connexion au cloud expirée : le mot de passe du compte cloud est demandé. */ auth?: boolean }

const INTERVAL = 15_000;
let status: SyncStatus = { state: 'off', pending: 0 };
const subs = new Set<() => void>();
function setStatus(s: Partial<SyncStatus>) {
  status = { ...status, ...s };
  subs.forEach((f) => f());
}
export const syncStatus = () => status;
export function useSyncStatus() {
  return useSyncExternalStore((cb) => { subs.add(cb); return () => subs.delete(cb); }, () => status);
}

export const getCloud = () => getMeta<CloudConfig | null>('cloud', null);

async function authRequest(cfg: CloudConfig, grant: 'password' | 'refresh_token', body: object) {
  const res = await fetch(`${cfg.url}/auth/v1/token?grant_type=${grant}`, {
    method: 'POST',
    headers: { apikey: cfg.anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 402) throw new CloudQuotaError();
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error_description || json.msg || json.message || `Erreur ${res.status}`);
  return { accessToken: json.access_token, refreshToken: json.refresh_token, expiresAt: Date.now() + (json.expires_in - 60) * 1000 };
}

/** Relie cet appareil au cloud avec le compte de la société. */
export async function connectCloud(url: string, anonKey: string, email: string, password: string) {
  const cfg: CloudConfig = { url: url.trim().replace(/\/+$/, ''), anonKey: anonKey.trim(), email: email.trim() };
  const tokens = await authRequest(cfg, 'password', { email: cfg.email, password });
  // Vérifie que la table de synchronisation existe.
  const check = await fetch(`${cfg.url}/rest/v1/records?select=id&limit=1`, { headers: headers({ ...cfg, ...tokens }) });
  if (!check.ok) throw new Error("Connexion réussie, mais la table « records » est introuvable. Exécutez le script SQL d'installation dans Supabase.");
  await setMeta('cloud', { ...cfg, ...tokens });
  await setMeta('lastRev', 0);
  syncNow();
}

export async function disconnectCloud() {
  await setMeta('cloud', null);
  setStatus({ state: 'off', error: undefined });
}

function headers(cfg: CloudConfig) {
  return { apikey: cfg.anonKey, Authorization: `Bearer ${cfg.accessToken}`, 'Content-Type': 'application/json' };
}

/**
 * Cloud bloqué par Supabase (erreur 402) : le quota gratuit du mois est dépassé. Ce n'est pas un problème de mot de
 * passe ; rien n'est perdu, les modifications restent sur l'appareil jusqu'au déblocage.
 */
export class CloudQuotaError extends Error {
  constructor() { super('Le cloud Supabase est bloqué par Supabase : le quota gratuit du mois est dépassé (erreur 402). Les ventes restent enregistrées sur cet appareil et partiront dès que le cloud sera débloqué : rien n’est perdu. Ne déliez pas l’appareil.'); this.name = 'CloudQuotaError'; }
}
const check402 = (res: Response) => { if (res.status === 402) throw new CloudQuotaError(); return res; };
/** Après un blocage 402, on ne réessaie tout seul que toutes les 10 minutes (un clic sur « Synchroniser » réessaie tout de suite). */
let quotaUntil = 0;
/** Connexion expirée : on ne réessaie tout seul que toutes les 2 minutes (le mot de passe est demandé). */
let authUntil = 0;
/** Numéros du cloud déjà reçus (marge de sécurité de 50 numéros sans tout retélécharger à chaque fois). */
const seenRevs = new Set<number>();

/** Connexion au cloud de cet appareil expirée (ex. mot de passe du compte cloud changé) : il faut le mot de passe. */
export class CloudAuthError extends Error {
  constructor(detail: string) { super(`La connexion de cet appareil au cloud a expiré (le mot de passe du compte cloud a peut-être été changé). Entrez le mot de passe du compte cloud dans Paramètres → Cloud et synchronisation : rien n’est perdu, les ventes en attente partiront ensuite. (${detail})`); this.name = 'CloudAuthError'; }
}
async function freshConfig(force = false): Promise<CloudConfig | null> {
  if (!getCloud()) return null;
  // Un seul renouvellement à la fois pour tous les onglets ouverts sur cet appareil : deux onglets qui renouvellent le
  // même jeton en même temps font croire au cloud à un vol de jeton, et il coupe la connexion de l'appareil
  // (« connexion expirée » du 16/11 sur un Mac avec plusieurs onglets ouverts).
  const run = () => refreshOnce(force);
  const locks = (navigator as any).locks;
  return locks?.request ? locks.request('tsena-cloud-refresh', run) : run();
}
async function refreshOnce(force: boolean): Promise<CloudConfig | null> {
  const before = getCloud();
  const cfg = ((await readMetaFresh<CloudConfig>('cloud').catch(() => undefined)) ?? before) as CloudConfig | null;
  if (!cfg) return null;
  // Un autre onglet vient de renouveler le jeton : on prend le sien.
  if (cfg.expiresAt && cfg.expiresAt > Date.now() && (!force || (before && cfg.accessToken !== before.accessToken))) return cfg;
  let tokens;
  try { tokens = await authRequest(cfg, 'refresh_token', { refresh_token: cfg.refreshToken }); }
  catch (e: any) {
    if (e?.name === 'CloudQuotaError' || !navigator.onLine || /fetch|network/i.test(String(e?.message))) throw e;
    const again = await readMetaFresh<CloudConfig>('cloud').catch(() => undefined);
    if (again && again.refreshToken !== cfg.refreshToken && again.expiresAt && again.expiresAt > Date.now()) return again;
    throw new CloudAuthError(e?.message ?? String(e));
  }
  const next = { ...cfg, ...tokens };
  await setMeta('cloud', next);
  return next;
}

/** Connexion cloud à jour (jeton renouvelé si besoin), pour appeler une fonction cloud (ex. assistant IA). */
export async function cloudSession(force = false): Promise<CloudConfig | null> { return freshConfig(force); }

/** Reprend la connexion au cloud avec le mot de passe du compte, sans rien effacer (ventes en attente gardées). */
export async function reloginCloud(password: string) {
  const cfg = getCloud();
  if (!cfg) throw new Error('Cet appareil n’est pas relié au cloud.');
  const tokens = await authRequest(cfg, 'password', { email: cfg.email, password });
  await setMeta('cloud', { ...cfg, ...tokens });
  authUntil = 0;
  setStatus({ auth: false, error: undefined });
  await syncNow(true);
}

let running = false;
let again = false;

export async function syncNow(manual?: unknown): Promise<void> {
  if (!manual && Date.now() < Math.max(quotaUntil, authUntil)) return;
  if (running) { again = true; return; }
  running = true;
  try {
    const pending = await outboxCount();
    setStatus({ pending });
    if (!getCloud()) { setStatus({ state: 'off' }); return; }
    if (!navigator.onLine) { setStatus({ state: 'offline' }); return; }
    setStatus({ state: 'syncing' });
    let cfg = await freshConfig();
    if (!cfg) return;
    // Jeton refusé (401) : on le renouvelle une fois avant de conclure.
    { const t = await fetch(`${cfg.url}/rest/v1/records?select=rev&limit=1`, { headers: headers(cfg) }).catch(() => null); if (t) check402(t); if (t && t.status === 401) cfg = (await freshConfig(true))!; }
    const device = getMeta('deviceId', '');
    const conflicts: SyncConflictLog[] = [];
    let sent = 0, received = 0, fixedSkew = 0;

    // 1. Réception des modifications des autres appareils, fusionnées champ par champ avec celles d'ici.
    const pull = async () => {
      let lastRev = getMeta<number>('lastRev', 0);
      // Cloud vidé ou recréé (la numérotation repart de 1) : cet appareil ne recevrait plus rien. On le détecte
      // en comparant avec le dernier numéro du cloud, et on reprend tout depuis le début (la fusion évite les doublons).
      if (lastRev > 0) {
        const top = check402(await fetch(`${cfg.url}/rest/v1/records?select=rev&order=rev.desc&limit=1`, { headers: headers(cfg) }));
        if (top.ok) { const [t] = await top.json(); if (!t || t.rev < lastRev) { lastRev = 0; await setMeta('lastRev', 0); } }
      }
      for (;;) {
        // Marge de sécurité de 50 numéros (une écriture plus lente peut arriver avec un numéro plus petit), mais on
        // ne télécharge que les fiches pas encore reçues : avant, les 50 dernières fiches étaient retéléchargées
        // toutes les 15 s par chaque appareil, ce qui a épuisé le quota gratuit de Supabase (blocage 402 du 31/10).
        const from = Math.max(0, lastRev - 50);
        const idx = check402(await fetch(`${cfg.url}/rest/v1/records?select=rev&rev=gt.${from}&order=rev.asc&limit=1000`, { headers: headers(cfg) }));
        if (!idx.ok) throw new Error(`Réception refusée (${idx.status})`);
        const revs: number[] = (await idx.json()).map((x: { rev: number }) => x.rev);
        const need = revs.filter((v) => !seenRevs.has(v));
        const rows: { tbl: string; id: string; data: any; rev: number }[] = [];
        for (let i = 0; i < need.length; i += 200) {
          const res = check402(await fetch(`${cfg.url}/rest/v1/records?select=tbl,id,data,rev&rev=in.(${need.slice(i, i + 200).join(',')})&order=rev.asc`, { headers: headers(cfg) }));
          if (!res.ok) throw new Error(`Réception refusée (${res.status})`);
          rows.push(...(await res.json()));
        }
        if (rows.length) {
          const r = await applyRemote(rows, 'sync');
          received += r.applied;
          conflicts.push(...r.conflicts);
        }
        for (const x of rows) seenRevs.add(x.rev);
        const maxRev = revs.reduce((m, x) => Math.max(m, x), lastRev);
        const progressed = maxRev > lastRev;
        lastRev = maxRev;
        for (const v of seenRevs) if (v < lastRev - 200) seenRevs.delete(v);
        await setMeta('lastRev', lastRev);
        if (revs.length < 1000 || !progressed) break;
      }
    };

    // 2. Envoi des modifications locales (fusionnées), par paquets. Renvoyer deux fois la même version ne crée
    //    jamais de doublon : chaque enregistrement a un identifiant unique, le cloud le remplace au lieu de l'ajouter.
    const rejected: { tbl: string; id: string }[] = [];
    const blocked: { tbl: string; id: string; error: string }[] = [];
    // Envoi d'un paquet ; s'il est refusé, il est coupé en deux jusqu'à trouver la fiche en cause : une seule fiche
    // refusée ne bloque plus tout l'appareil (les autres ventes partent quand même), elle est signalée à part.
    const send = async (rows: { tbl: string; id: string; data: unknown; updated_at?: string; device: string }[]): Promise<void> => {
      if (!rows.length) return;
      const res = await fetch(`${cfg.url}/rest/v1/records?on_conflict=tbl,id&select=tbl,id,updated_at,rev`, {
        method: 'POST',
        headers: { ...headers(cfg), Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify(rows),
      });
      check402(res);
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        if ([401, 403, 502, 503, 504].includes(res.status)) throw new Error(`Envoi refusé (${res.status}) ${text}`);
        if (rows.length > 1) { const half = Math.ceil(rows.length / 2); await send(rows.slice(0, half)); await send(rows.slice(half)); return; }
        blocked.push({ tbl: rows[0].tbl, id: rows[0].id, error: `(${res.status}) ${text}`.slice(0, 300) });
        return;
      }
      sent += rows.length;
      // Vérification : le cloud ignore sans rien dire une version qu'il croit plus ancienne que la sienne (heure du
      // téléphone en retard…). Ces fiches ne reviennent pas dans la réponse : on va chercher la version du cloud,
      // on la fusionne avec celle d'ici (les modifications d'ici repartent, plus récentes), et on renvoie.
      let back: unknown = null;
      try { back = await res.json(); } catch { back = null; }
      if (Array.isArray(back)) {
        const ok = new Set(back.filter((b: any) => b && b.tbl).map((b: any) => b.tbl + ':' + b.id));
        for (const b of back as any[]) if (b && typeof b.rev === 'number') seenRevs.add(b.rev); // déjà ici : inutile de les retélécharger
        for (const r of rows) if (!ok.has(r.tbl + ':' + r.id)) rejected.push({ tbl: r.tbl, id: r.id });
      }
    };
    const push = async () => {
      const entries = await outboxEntries();
      // Paquets de 200 fiches au plus et d'environ 1 Mo au plus (photos, tickets…).
      let i = 0;
      while (i < entries.length) {
        const chunk: typeof entries = []; const rows: { tbl: string; id: string; data: unknown; updated_at?: string; device: string }[] = [];
        let bytes = 0;
        while (i < entries.length && chunk.length < 200) {
          const e = entries[i]; const r = getRaw(e.tbl, e.id);
          const size = r ? JSON.stringify(r).length : 0;
          if (chunk.length && bytes + size > 1_000_000) break;
          chunk.push(e); i++;
          if (r) { rows.push({ tbl: e.tbl, id: r.id, data: r, updated_at: r.updatedAt, device }); bytes += size; }
        }
        const before = blocked.length;
        await send(rows);
        // Les fiches refusées restent dans la file (nouvel essai au prochain passage) ; les autres sont parties.
        const stuck = new Set(blocked.slice(before).map((b) => b.tbl + ':' + b.id));
        await outboxClear(chunk.filter((e) => !stuck.has(e.tbl + ':' + e.id))); // seulement les entrées qui n'ont pas changé pendant l'envoi
      }
    };

    // Fiches refusées par le cloud (version jugée plus ancienne) : version du cloud reçue et fusionnée avec celle d'ici.
    const reconcile = async () => {
      const list = rejected.splice(0);
      const byTbl = new Map<string, string[]>();
      for (const r of list) byTbl.set(r.tbl, [...new Set([...(byTbl.get(r.tbl) ?? []), r.id])]);
      for (const [tbl, ids] of byTbl) {
        for (let i = 0; i < ids.length; i += 50) {
          const part = ids.slice(i, i + 50).map((x) => `"${x.replace(/"/g, '')}"`).join(',');
          const res = await fetch(`${cfg.url}/rest/v1/records?select=tbl,id,data,rev&tbl=eq.${encodeURIComponent(tbl)}&id=in.(${encodeURIComponent(part)})`, { headers: headers(cfg) });
          if (!res.ok) throw new Error(`Vérification refusée (${res.status})`);
          const rows = await res.json();
          const r = await applyRemote(rows, 'sync');
          received += r.applied; conflicts.push(...r.conflicts);
        }
      }
      fixedSkew += list.length;
    };

    // Rattrapage (toutes les 20 min) : une grosse écriture lente (ex. un arrivage de 300 articles) peut recevoir des
    // numéros plus petits que des ventes enregistrées pendant qu'elle s'écrit ; un appareil qui a reçu ces ventes entre-
    // temps « sautait » alors l'arrivage (articles inconnus → « Sans page », stock faux). On compare donc la liste des
    // fiches du cloud (numéro et version seulement, quelques Ko) avec celles d'ici et on télécharge ce qui manque.
    const catchUp = async () => {
      if (Date.now() - getMeta<number>('catchUpAt', 0) < 20 * 60_000) return;
      const since = new Date(Date.now() - 10 * 86_400_000).toISOString();
      const plan: [TableName, string][] = [
        ['categories', ''], ['products', ''], ['variants', ''],
        ...(['purchases', 'receptions', 'stockMoves', 'orders', 'customers', 'cashMoves', 'handovers', 'courierSettlements'] as TableName[]).map((t) => [t, `&updated_at=gte.${encodeURIComponent(since)}`] as [TableName, string]),
      ];
      for (const [tbl, extra] of plan) {
        const miss: string[] = [];
        for (let off = 0; ; off += 1000) {
          const res = check402(await fetch(`${cfg.url}/rest/v1/records?select=id,v:data->_v&tbl=eq.${tbl}${extra}&order=id&offset=${off}&limit=1000`, { headers: headers(cfg) }));
          if (!res.ok) return;
          const list: { id: string; v: unknown }[] = await res.json();
          for (const x of list) { const r = getRaw(tbl, x.id); if (!r || (typeof x.v === 'number' && Number(r._v ?? 0) < x.v)) miss.push(x.id); }
          if (list.length < 1000) break;
        }
        for (let i = 0; i < miss.length; i += 50) {
          const part = miss.slice(i, i + 50).map((x) => `"${x.replace(/"/g, '')}"`).join(',');
          const res = check402(await fetch(`${cfg.url}/rest/v1/records?select=tbl,id,data,rev&tbl=eq.${tbl}&id=in.(${encodeURIComponent(part)})`, { headers: headers(cfg) }));
          if (!res.ok) return;
          const r = await applyRemote(await res.json(), 'sync');
          received += r.applied; conflicts.push(...r.conflicts);
        }
      }
      await setMeta('catchUpAt', Date.now());
    };

    // Réception d'abord ; si elle échoue, on envoie quand même les ventes de cet appareil, puis on signale l'erreur.
    let pullError: unknown = null;
    try { await pull(); } catch (e) { pullError = e; }
    await push();
    if (rejected.length) { await reconcile(); await push(); }
    if (pullError) throw pullError;
    await pull();                                   // confirme : ce qui revient du cloud est fusionné à nouveau
    if (await outboxCount()) { await push(); if (rejected.length) { await reconcile(); await push(); } await pull(); }
    await catchUp().catch((e) => { if (e?.name === 'CloudQuotaError') throw e; }); // un rattrapage raté sera refait au prochain passage

    // 3. Conflits réels (même champ modifié ici hors ligne et sur un autre appareil) : gardés pour vérification.
    if (conflicts.length) {
      const uniq = [...new Map(conflicts.map((c) => [`${c.tbl}|${c.recId}|${c.field}|${c.keptStamp}|${c.lostStamp}`, c])).values()];
      await save('syncConflicts', uniq.map((c) => ({
        id: `cf_${c.tbl}_${c.recId}_${c.field}_${Math.min(c.keptStamp, c.lostStamp)}_${Math.max(c.keptStamp, c.lostStamp)}`, tbl: c.tbl, recId: c.recId, field: c.field, kept: c.kept, lost: c.lost, keptBy: c.keptBy, lostBy: c.lostBy, keptDev: c.keptDev, lostDev: c.lostDev,
        keptAt: new Date(c.keptStamp).toISOString(), lostAt: new Date(c.lostStamp).toISOString(), resolved: false,
      })));
    }
    await ensureDeviceCode();

    authUntil = 0; quotaUntil = 0;
    if (sent || received || conflicts.length) await logSync({ sent, received, conflicts: conflicts.length });
    const uniqBlocked = [...new Map(blocked.map((b) => [b.tbl + ':' + b.id, b])).values()];
    await setMeta('syncBlocked', uniqBlocked.map((b) => ({ ...b, at: new Date().toISOString() })));
    if (uniqBlocked.length) {
      const msg = `${uniqBlocked.length} fiche(s) refusée(s) par le cloud (le reste est bien synchronisé) : ${uniqBlocked[0].tbl} ${uniqBlocked[0].error}`;
      await logSync({ sent, received, conflicts: 0, error: msg }).catch(() => {});
      setStatus({ state: 'error', pending: await outboxCount(), lastSync: new Date().toISOString(), error: msg });
    } else setStatus({ state: 'ok', pending: await outboxCount(), lastSync: new Date().toISOString(), error: undefined });
  } catch (e: any) {
    if (navigator.onLine) await logSync({ sent: 0, received: 0, conflicts: 0, error: e?.message ?? String(e) }).catch(() => {});
    if (e?.name === 'CloudQuotaError') quotaUntil = Date.now() + 10 * 60_000;
    authUntil = e?.name === 'CloudAuthError' ? Date.now() + 2 * 60_000 : 0;
    setStatus({ state: navigator.onLine ? 'error' : 'offline', error: e?.message ?? String(e), auth: e?.name === 'CloudAuthError', pending: await outboxCount() });
  } finally {
    running = false;
    if (again) { again = false; setTimeout(syncNow, 500); }
  }
}

// ---------- Historique de synchronisation (propre à cet appareil, 100 dernières lignes) ----------
export interface SyncLogLine { at: string; sent: number; received: number; conflicts: number; error?: string }
async function logSync(l: Omit<SyncLogLine, 'at'>) {
  const cur = getMeta<SyncLogLine[]>('syncLog', []);
  const last = cur[0];
  if (l.error && last?.error === l.error) return; // même erreur répétée : une seule ligne
  await setMeta('syncLog', [{ at: new Date().toISOString(), ...l }, ...cur].slice(0, 100));
}

let debounce: ReturnType<typeof setTimeout> | undefined;
export function startSync() {
  setWriteHook(() => {
    outboxCount().then((pending) => setStatus({ pending }));
    clearTimeout(debounce);
    debounce = setTimeout(syncNow, 1500);
  });
  window.addEventListener('online', () => syncNow());
  window.addEventListener('offline', () => setStatus({ state: getCloud() ? 'offline' : 'off' }));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncNow(); });
  setInterval(syncNow, INTERVAL);
  syncNow();
}

// ---------- Appareils : une lettre par appareil (A, B, C…) pour des numéros uniques même hors ligne ----------
export interface DeviceRec extends BaseRecord { code: string; name?: string; lastSeen?: string }
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const codeAt = (i: number) => (i < LETTERS.length ? LETTERS[i] : LETTERS[Math.floor(i / LETTERS.length) - 1] + LETTERS[i % LETTERS.length]);

export async function ensureDeviceCode() {
  const me = getMeta<string>('deviceId', '');
  if (!me) return;
  let code = getMeta<string>('deviceCode', '');
  const mine = getRaw('devices', me) as DeviceRec | undefined;
  const others = all<DeviceRec>('devices').filter((d) => d.id !== me);
  // Deux appareils reliés au même moment ont pris la même lettre : le plus ancien la garde.
  const clash = code && others.find((d) => d.code === code && (d.createdAt < (mine?.createdAt ?? '9') || (d.createdAt === mine?.createdAt && d.id < me)));
  if (!code || clash) {
    const taken = new Set(others.map((d) => d.code));
    let i = 0; while (taken.has(codeAt(i))) i++;
    code = codeAt(i);
    await setMeta('deviceCode', code);
  }
  const today = new Date().toISOString().slice(0, 10);
  if (!mine || mine.deleted || mine.code !== code || mine.name !== getMeta('deviceName', '') || (mine.lastSeen ?? '') < today) {
    await save('devices', { id: me, code, name: getMeta('deviceName', ''), lastSeen: new Date().toISOString() });
  }
}

/**
 * Vérification rapide et légère (poste d'impression) : y a-t-il dans le cloud une fiche plus récente de cette table ?
 * Si oui, on synchronise tout de suite (au lieu d'attendre le prochain passage). Quelques octets par appel.
 */
export async function peekNewer(tbl: string): Promise<boolean> {
  const cfg = getCloud();
  if (!cfg || !navigator.onLine || running) return false;
  try {
    const c = await freshConfig();
    if (!c) return false;
    const res = await fetch(`${c.url}/rest/v1/records?select=rev&tbl=eq.${encodeURIComponent(tbl)}&rev=gt.${getMeta<number>('lastRev', 0)}&limit=1`, { headers: headers(c) });
    if (!res.ok) return false;
    const rows = await res.json();
    if (Array.isArray(rows) && rows.length) { void syncNow(); return true; }
  } catch { /* hors ligne */ }
  return false;
}
