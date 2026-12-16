// Mise en page de l'onglet « Livraisons JJ-MM-AAAA » du cahier Google Sheets.
// Tout est décidé ici, dans l'application : le script Google se contente d'appliquer
// la grille et les formats reçus, il n'a plus besoin d'être modifié.

type Cell = string | number;
export interface SheetFmt { r: number; c: number; nr?: number; nc?: number; bg?: string; bold?: boolean; size?: number; color?: string; align?: 'left' | 'center' | 'right'; num?: string; border?: string; clip?: boolean }
export interface SheetLayout { grid: Cell[][]; fmt: SheetFmt[]; widths: Record<number, number>; frozen: number; auto: number; protect: boolean }

const MOIS = ['JANVIER', 'FEVRIER', 'MARS', 'AVRIL', 'MAI', 'JUIN', 'JUILLET', 'AOUT', 'SEPTEMBRE', 'OCTOBRE', 'NOVEMBRE', 'DECEMBRE'];
const maj = (x: unknown) => String(x ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().trim();
const nb = (x: unknown) => { const s = String(x ?? '').replace(/[^\d]/g, ''); return s ? Number(s) : 0; };
const VIOLET = '#E9D7F0';

/** `table` = sheetTable(day) : en-tête, commandes (plus récente d'abord), « Total (n) », vide, récap livreurs. */
export function sheetLayout(day: string, table: Cell[][]): SheetLayout {
  const L: Cell[][] = [], R: Cell[][] = [];
  let i = 1;
  for (; i < table.length; i++) { if (String(table[i][0]).startsWith('Total')) break; L.push(table[i]); }
  for (i = i + 1; i < table.length; i++) { const a = String(table[i][0] || ''); if (!a || a === 'Livreur' || a === 'TOTAL') continue; R.push(table[i]); }
  L.reverse(); // plus ancienne en premier, comme le cahier

  const H = ['LIEU', 'CLIENT', 'CONTACT', 'LIVREUR', 'VALEUR ARTICLE', 'ARTICLES', 'FRAIS DE LIVRAISON', 'STATUS', 'MOYEN DE PAIEMENT', 'RESPONSABLE', 'N° COMMANDE', 'HEURE SCAN'];
  const D: Cell[][] = L.map((r) => {
    const tel = String(r[4] || '').replace(/\D/g, '').replace(/^0+/, '');
    return [maj(r[2]), maj(r[3]), tel ? Number(tel) : '', maj(r[5]), nb(r[6]), maj(r[7]), nb(r[8]), maj(r[9]), maj(r[10]), maj(r[11]), r[1], r[0]];
  });
  const tv = D.reduce((t, d) => t + Number(d[4]), 0), tf = D.reduce((t, d) => t + Number(d[6]), 0);
  const top = 3, n = D.length, par = 5, c0 = H.length + 2;
  const nBlocs = Math.max(1, Math.ceil(R.length / par));
  const height = Math.max(top + n + 1, top + nBlocs * 6);
  const width = c0 + par;
  const grid: Cell[][] = Array.from({ length: height }, () => Array(width).fill(''));
  const fmt: SheetFmt[] = [];
  const put = (r: number, c: number, v: Cell) => { grid[r - 1][c - 1] = v; };

  const [y, m, d] = day.split('-');
  put(1, 1, `LIVRAISON ${Number(d)} ${MOIS[Number(m) - 1]} ${y}`);
  fmt.push({ r: 1, c: 1, size: 16, bold: true });

  // ---- Liste ----
  H.forEach((h, j) => put(top, j + 1, h));
  fmt.push({ r: top, c: 1, nc: H.length, bg: VIOLET, bold: true, align: 'center' });
  D.forEach((row, k) => row.forEach((v, j) => put(top + 1 + k, j + 1, v)));
  if (n) fmt.push({ r: top + 1, c: 1, nr: n, nc: H.length, align: 'center' });
  put(top + n + 1, 1, `TOTAL (${n})`); put(top + n + 1, 5, tv); put(top + n + 1, 7, tf);
  fmt.push({ r: top + n + 1, c: 1, nc: H.length, bold: true, align: 'center' });
  fmt.push({ r: top, c: 1, nr: n + 2, nc: H.length, border: '#999999' });
  fmt.push({ r: top + 1, c: 5, nr: n + 1, num: '#,##0' });
  fmt.push({ r: top + 1, c: 7, nr: n + 1, num: '#,##0' });
  fmt.push({ r: top + 1, c: 6, nr: n + 1, clip: true });

  // ---- TOTAL LIVREUR ----
  const totMob = R.reduce((t, r) => t + nb(r[5]), 0);
  put(1, c0, 'TOTAL LIVREUR'); fmt.push({ r: 1, c: c0, size: 16, bold: true });
  put(1, c0 + 3, 'TOTAL MOBILE MONEY'); fmt.push({ r: 1, c: c0 + 3, bold: true });
  put(1, c0 + 4, totMob); fmt.push({ r: 1, c: c0 + 4, num: '#,##0', size: 16, bold: true, color: '#E00000' });
  const lab = ['NBR DE COLIS', 'TOTAL FRAIS', 'TOTAL MVOLA', 'NBR RETOUR'];
  for (let b = 0; b < nBlocs; b++) {
    const ligne = top + b * 6, bloc = R.slice(b * par, b * par + par);
    lab.forEach((t, k) => put(ligne + 1 + k, c0, t));
    fmt.push({ r: ligne + 1, c: c0, nr: 4, size: 9 });
    if (!bloc.length) continue;
    bloc.forEach((r, j) => {
      put(ligne, c0 + 1 + j, maj(r[0]));
      [nb(r[1]), nb(r[3]), nb(r[5]), nb(r[6])].forEach((v, k) => put(ligne + 1 + k, c0 + 1 + j, v));
    });
    fmt.push({ r: ligne, c: c0 + 1, nc: bloc.length, bg: VIOLET, bold: true, align: 'center' });
    fmt.push({ r: ligne + 1, c: c0 + 1, nr: 4, nc: bloc.length, num: '#,##0', bold: true, align: 'center' });
    fmt.push({ r: ligne, c: c0 + 1, nr: 5, nc: bloc.length, border: '#000000' });
  }
  return { grid, fmt, widths: { 6: 170 }, frozen: top, auto: width, protect: true };
}
