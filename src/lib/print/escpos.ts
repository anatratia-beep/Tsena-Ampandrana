// Langage ESC/POS : celui des imprimantes à tickets (58 mm et 80 mm, Bluetooth ou USB).
import { layout, logoFor, type PrintDoc } from './doc';

/**
 * Jeux de caractères (accents). « cp858 » est l'ancien réglage : il est désormais traité comme PC850 (table 2),
 * qui imprime correctement « À », « é »… sur les imprimantes chinoises ; « € » s'écrit alors « EUR ».
 */
export type Charset = 'cp850' | 'cp858' | 'wpc1252' | 'wpc1252cn' | 'ascii';
export const CHARSETS: Record<Charset, string> = {
  cp850: 'A — PC850 (recommandé)',
  cp858: 'B — PC858 (ancien réglage, traité comme PC850)',
  wpc1252: 'C — Windows-1252 (Epson)',
  wpc1252cn: 'D — Windows-1252 (imprimantes 58 mm chinoises)',
  ascii: 'E — Sans accents',
};
/** Jeux proposés dans la liste (« cp858 » seulement s'il est déjà choisi). */
export const charsetOptions = (current?: Charset) => (Object.keys(CHARSETS) as Charset[]).filter((k) => k !== 'cp858' || current === 'cp858');
/** Numéro de table ESC t de chaque jeu. */
export const CHARSET_TABLE: Record<Charset, number> = { cp850: 2, cp858: 2, wpc1252: 16, wpc1252cn: 11, ascii: 0 };

// Correspondance des lettres accentuées pour la page de code PC850.
const CP850: Record<string, number> = {
  Ç: 0x80, ü: 0x81, é: 0x82, â: 0x83, ä: 0x84, à: 0x85, å: 0x86, ç: 0x87, ê: 0x88, ë: 0x89, è: 0x8a, ï: 0x8b, î: 0x8c, ì: 0x8d, Ä: 0x8e, Å: 0x8f,
  É: 0x90, æ: 0x91, Æ: 0x92, ô: 0x93, ö: 0x94, ò: 0x95, û: 0x96, ù: 0x97, ÿ: 0x98, Ö: 0x99, Ü: 0x9a, ø: 0x9b, '£': 0x9c, Ø: 0x9d,
  á: 0xa0, í: 0xa1, ó: 0xa2, ú: 0xa3, ñ: 0xa4, Ñ: 0xa5, '«': 0xae, '»': 0xaf, Á: 0xb5, Â: 0xb6, À: 0xb7, Ê: 0xd2, Ë: 0xd3, È: 0xd4,
  Í: 0xd6, Î: 0xd7, Ï: 0xd8, Ó: 0xe0, Ô: 0xe2, Ò: 0xe3, Ú: 0xe9, Û: 0xea, Ù: 0xeb, '°': 0xf8, '·': 0xfa,
};
const stripAccents = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[«»]/g, '"').replace(/€/g, 'EUR').replace(/·/g, '.').replace(/°/g, 'o');

export function encodeText(s: string, cs: Charset): number[] {
  const out: number[] = [];
  const pc850 = cs === 'cp850' || cs === 'cp858';
  const w1252 = cs === 'wpc1252' || cs === 'wpc1252cn';
  for (const ch of cs === 'ascii' ? stripAccents(s) : s) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80) out.push(c);
    else if (pc850 && CP850[ch] != null) out.push(CP850[ch]);
    else if (w1252 && ch === '€') out.push(0x80);
    else if (w1252 && c <= 0xff) out.push(c);
    else out.push(...[...stripAccents(ch)].map((x) => (x.charCodeAt(0) < 0x80 ? x.charCodeAt(0) : 0x3f)));
  }
  return out;
}

const ESC = 0x1b, GS = 0x1d, FS = 0x1c;

/**
 * Début de chaque envoi : remise à zéro (ESC @) puis sortie du mode chinois (FS .).
 * Les Xprinter et beaucoup d'imprimantes vendues ici démarrent en mode chinois : les lettres accentuées
 * (é, è…) y deviennent des caractères chinois (« T俵 », « r闋ssie »).
 */
const INIT = [ESC, 0x40, FS, 0x2e];

/**
 * Avance du papier de `mm` millimètres, par des sauts de ligne (LF) avec un interligne fixe de 3 mm (ESC 3 24).
 * Certaines imprimantes (Xprinter…) ignorent l'avance ESC J en fin de ticket : la fin restait alors
 * dans l'imprimante et ne sortait qu'avec le ticket suivant. Un saut de ligne marche sur toutes.
 */
export function feedBytes(mm: number): number[] {
  const lines = Math.ceil((Math.max(0, mm) * 8) / 24);
  if (!lines) return [];
  return [ESC, 0x33, 24, ...new Array(lines).fill(0x0a), ESC, 0x32];
}
/**
 * Fin de ticket : l'espace blanc, puis un petit point. Certaines imprimantes (Xprinter XP-80TS…) n'avancent pas
 * le papier pour des lignes vides tant que rien d'autre n'est imprimé : la fin du ticket restait dans l'imprimante
 * et ne sortait qu'au ticket suivant. Le point oblige l'imprimante à faire l'avance tout de suite ; il est imprimé
 * sous la tête, donc à l'intérieur de l'imprimante (il ne se voit pas sur le ticket détaché).
 */
export function endBytes(mm: number): number[] {
  return [...feedBytes(mm), ESC, 0x61, 1, 0x2e, 0x0a, ESC, 0x61, 0];
}
export const DEFAULT_FEED_MM = 20;

/**
 * Logo converti en image noir et blanc (points de l'imprimante). Même qualité, mais seulement la largeur du logo
 * (centré par l'imprimante) et sans les lignes blanches autour : 2 à 3 fois moins d'octets à envoyer en Bluetooth.
 * Le résultat est gardé en mémoire : le logo n'est calculé qu'une fois.
 */
const rasterCache = new Map<string, number[]>();
export async function logoRaster(dataUrl: string, dots: number): Promise<number[]> {
  const key = `${dots}|${dataUrl.length}|${dataUrl.slice(-64)}`;
  const hit = rasterCache.get(key);
  if (hit) return hit;
  const img = new Image();
  img.src = dataUrl;
  await img.decode();
  const maxW = Math.min(dots, Math.round(dots * 0.6));
  const scale = Math.min(maxW / img.width, 160 / img.height, 1.5);
  const w = Math.max(8, Math.round(img.width * scale)), h = Math.max(1, Math.round(img.height * scale));
  const W = Math.ceil(w / 8) * 8; // largeur arrondie à l'octet
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, h);
  ctx.drawImage(img, Math.round((W - w) / 2), 0, w, h);
  const px = ctx.getImageData(0, 0, W, h).data;
  const bytesPerRow = W / 8;
  // Tramage (Floyd-Steinberg) pour garder les nuances du logo.
  const lum = new Float32Array(W * h);
  for (let i = 0; i < W * h; i++) lum[i] = px[i * 4 + 3] < 16 ? 255 : 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
  const data: number[] = new Array(bytesPerRow * h).fill(0);
  for (let y = 0; y < h; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, old = lum[i], val = old < 128 ? 0 : 255, err = old - val;
    if (val === 0) data[y * bytesPerRow + (x >> 3)] |= 0x80 >> (x & 7);
    if (x + 1 < W) lum[i + 1] += (err * 7) / 16;
    if (y + 1 < h) { if (x > 0) lum[i + W - 1] += (err * 3) / 16; lum[i + W] += (err * 5) / 16; if (x + 1 < W) lum[i + W + 1] += err / 16; }
  }
  // Lignes entièrement blanches en haut et en bas : retirées (rien ne change à l'impression).
  const blank = (y: number) => { for (let k = 0; k < bytesPerRow; k++) if (data[y * bytesPerRow + k]) return false; return true; };
  let top = 0, bot = h - 1;
  while (top < bot && blank(top)) top++;
  while (bot > top && blank(bot)) bot--;
  const rows = bot - top + 1;
  const body = data.slice(top * bytesPerRow, (bot + 1) * bytesPerRow);
  // Le logo est envoyé en bandes de 24 lignes : une seule grande image dépasse la mémoire de certaines imprimantes,
  // qui s'arrêtent alors au milieu du ticket.
  const out: number[] = [];
  for (let y = 0; y < rows; y += 24) {
    const n = Math.min(24, rows - y);
    out.push(GS, 0x76, 0x30, 0x00, bytesPerRow & 0xff, bytesPerRow >> 8, n & 0xff, n >> 8,
      ...body.slice(y * bytesPerRow, (y + n) * bytesPerRow));
  }
  rasterCache.set(key, out);
  return out;
}

export interface EncodeOpts { cols: number; charset: Charset; cut: boolean; logo?: string | null; copies?: number; feedMm?: number }

export async function encodeDoc(doc: PrintDoc, o: EncodeOpts): Promise<Uint8Array> {
  const dots = o.cols >= 48 ? 576 : 384;
  const rows = layout(doc, o.cols);
  const feed = feedBytes(o.feedMm ?? DEFAULT_FEED_MM);
  // Un logo par ligne « logo » : celui de la page si le document en a un, sinon celui de la société.
  const rasters = new Map<string, number[]>();
  for (const r of rows) { const src = r.logo ? logoFor(r, o.logo) : undefined; if (src && !rasters.has(src)) { try { rasters.set(src, await logoRaster(src, dots)); } catch { rasters.set(src, []); } } }
  const one: number[] = [...INIT]; // initialisation, sans mode chinois
  one.push(ESC, 0x74, CHARSET_TABLE[o.charset] ?? 2);
  let bold = false, size = 0;
  const setSize = (n: number) => { if (n !== size) { size = n; one.push(GS, 0x21, n); } };
  for (const r of rows) {
    if (r.logo) { const src = logoFor(r, o.logo); const logo = src ? rasters.get(src) ?? [] : []; if (logo.length) one.push(ESC, 0x61, 1, ...logo, ESC, 0x61, 0); continue; }
    if (r.qr) {
      const data = [...new TextEncoder().encode(r.qr)];
      const len = data.length + 3;
      one.push(ESC, 0x61, 1);
      one.push(GS, 0x28, 0x6b, 4, 0, 0x31, 0x41, 0x32, 0x00); // modèle 2
      one.push(GS, 0x28, 0x6b, 3, 0, 0x31, 0x43, 4);          // taille des points (petit QR)
      one.push(GS, 0x28, 0x6b, 3, 0, 0x31, 0x45, 0x31);       // correction M
      one.push(GS, 0x28, 0x6b, len & 0xff, len >> 8, 0x31, 0x50, 0x30, ...data);
      one.push(GS, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30, 0x0a); // impression
      one.push(ESC, 0x61, 0);
      continue;
    }
    if (r.bar) {
      const data = [...new TextEncoder().encode('{B' + r.bar)];
      one.push(ESC, 0x61, 1, GS, 0x68, 80, GS, 0x77, 2, GS, 0x48, 0, GS, 0x6b, 73, data.length, ...data, 0x0a, ESC, 0x61, 0);
      continue;
    }
    // Entre deux documents joints : même espace blanc qu'en fin de ticket, puis coupe.
    if (r.cut) { one.push(...feed); if (o.cut) one.push(GS, 0x56, 0x42, 0x00); continue; }
    if (!!r.bold !== bold) { bold = !!r.bold; one.push(ESC, 0x45, bold ? 1 : 0); }
    setSize(r.big ? 0x11 : r.tall ? 0x01 : 0x00);
    one.push(...encodeText(r.s.replace(/\s+$/, ''), o.charset), 0x0a);
  }
  if (bold) one.push(ESC, 0x45, 0);
  setSize(0);
  if (o.cut) { one.push(...feed, GS, 0x56, 0x42, 0x00); } // la coupe fait avancer le papier elle-même
  else one.push(...endBytes(o.feedMm ?? DEFAULT_FEED_MM)); // espace blanc en bas pour déchirer sans couper le texte
  const all: number[] = [];
  for (let i = 0; i < Math.max(1, o.copies ?? 1); i++) all.push(...one);
  return new Uint8Array(all);
}

/** « Test des accents » : une ligne par jeu (A, C, D), chacune avec sa table, pour choisir la bonne lettre. */
export function accentTestBytes(printerName: string, feedMm = DEFAULT_FEED_MM): Uint8Array {
  const sample = 'é è à ç ê ô û ï É';
  const b: number[] = [...INIT, ESC, 0x74, 2, ESC, 0x61, 1, ESC, 0x45, 1, ...encodeText('TEST DES ACCENTS', 'ascii'), 0x0a, ESC, 0x45, 0, ...encodeText(printerName, 'ascii'), 0x0a, ESC, 0x61, 0, 0x0a];
  const sets: [string, Charset][] = [['A', 'cp850'], ['C', 'wpc1252'], ['D', 'wpc1252cn']];
  for (const [letter, cs] of sets) {
    b.push(ESC, 0x74, CHARSET_TABLE[cs], ...encodeText(`${letter} : ${sample}`, cs), 0x0a);
  }
  b.push(ESC, 0x74, 0, 0x0a, ...encodeText('Choisissez la lettre dont la ligne', 'ascii'), 0x0a, ...encodeText('est bien imprimee.', 'ascii'), 0x0a);
  b.push(...endBytes(feedMm));
  return new Uint8Array(b);
}
