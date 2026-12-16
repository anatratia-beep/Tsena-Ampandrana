// Code-barres Code 128 (jeu B) : lisible par tous les lecteurs, même les lecteurs laser qui ne lisent pas les QR codes.
const P = [
  '212222','222122','222221','121223','121322','131222','122213','122312','132212','221213','221312','231212','112232','122132','122231','113222','123122','123221','223211','221132',
  '221231','213212','223112','312131','311222','321122','321221','312212','322112','322211','212123','212321','232121','111323','131123','131321','112313','132113','132311','211313',
  '231113','231311','112133','112331','132131','113123','113321','133121','313121','211331','231131','213113','213311','213131','311123','311321','331121','312113','312311','332111',
  '314111','221411','431111','111224','111422','121124','121421','141122','141221','112214','112412','122114','122411','142112','142211','241211','221114','413111','241112','134111',
  '111242','121142','121241','114212','124112','124211','411212','421112','421211','212141','214121','412121','111143','111341','131141','114113','114311','411113','411311','113141',
  '114131','311141','411131','211412','211214','211232','2331112',
];
/** Modules (true = barre) du code, zones blanches de 10 modules comprises. Caractères ASCII 32 à 126. */
export function code128(data: string): boolean[] {
  const vals = [...data].map((c) => Math.min(94, Math.max(0, c.charCodeAt(0) - 32)));
  let sum = 104;
  vals.forEach((v, i) => { sum += v * (i + 1); });
  const codes = [104, ...vals, sum % 103, 106];
  const out: boolean[] = Array(10).fill(false);
  for (const c of codes) [...P[c]].forEach((w, i) => { for (let k = 0; k < +w; k++) out.push(i % 2 === 0); });
  return out.concat(Array(10).fill(false));
}
export function code128Svg(data: string, module = 2, height = 50): string {
  const m = code128(data);
  let rects = '';
  m.forEach((on, i) => { if (on) rects += `<rect x="${i * module}" y="0" width="${module}" height="${height}"/>`; });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${m.length * module}" height="${height}" viewBox="0 0 ${m.length * module} ${height}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><g fill="#000">${rects}</g></svg>`;
}
