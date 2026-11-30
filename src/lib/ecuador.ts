/**
 * Reconocimiento de datos de operaciones y administración de Ecuador, sin IA y sin red:
 * todo se calcula aquí, en el navegador, con reglas fijas (dígitos verificadores, estructura de la clave de acceso).
 */

export type DataKind = 'clave' | 'ruc' | 'dai' | 'monto';

export interface DataInfo {
  kind: DataKind;
  /** Valor normalizado (sin espacios ni puntos en los números largos; monto como 1234.56). */
  value: string;
  /** Nombre corto para el usuario. */
  title: string;
  /** Qué se entendió del dato, una línea por hecho. */
  lines: string[];
  /** false si el dígito verificador no cuadra. */
  valid?: boolean;
}

const digitsOnly = (s: string) => s.replace(/[\s.\-]/g, '');

/** Oculta la parte central de un número: 1790•••001. */
export function maskValue(v: string): string {
  if (v.length <= 8) return '•••';
  return `${v.slice(0, 4)}•••${v.slice(-3)}`;
}

const PROVINCIAS: Record<string, string> = {
  '01': 'Azuay', '02': 'Bolívar', '03': 'Cañar', '04': 'Carchi', '05': 'Cotopaxi', '06': 'Chimborazo',
  '07': 'El Oro', '08': 'Esmeraldas', '09': 'Guayas', '10': 'Imbabura', '11': 'Loja', '12': 'Los Ríos',
  '13': 'Manabí', '14': 'Morona Santiago', '15': 'Napo', '16': 'Pastaza', '17': 'Pichincha', '18': 'Tungurahua',
  '19': 'Zamora Chinchipe', '20': 'Galápagos', '21': 'Sucumbíos', '22': 'Orellana', '23': 'Santo Domingo de los Tsáchilas',
  '24': 'Santa Elena', '30': 'Ecuatorianos en el exterior',
};

/** Módulo 10 (cédula y RUC de persona natural): los 10 primeros dígitos. */
function mod10Ok(d: string): boolean {
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let p = Number(d[i]) * (i % 2 === 0 ? 2 : 1);
    if (p > 9) p -= 9;
    sum += p;
  }
  return (10 - (sum % 10)) % 10 === Number(d[9]);
}

/** Módulo 11 con coeficientes fijos: devuelve el dígito esperado. */
function mod11Digit(d: string, coef: number[]): number {
  let sum = 0;
  for (let i = 0; i < coef.length; i++) sum += Number(d[i]) * coef[i];
  const r = 11 - (sum % 11);
  return r === 11 ? 0 : r;
}

/** Valida un RUC de 13 dígitos. */
export function checkRuc(ruc: string): { valid: boolean; tipo: string; provincia: string } | null {
  if (!/^\d{13}$/.test(ruc)) return null;
  const prov = PROVINCIAS[ruc.slice(0, 2)];
  const t = Number(ruc[2]);
  let valid = false;
  let tipo = '';
  if (!prov) {
    return { valid: false, tipo: 'No reconocido', provincia: '' };
  }
  if (t <= 5) {
    tipo = 'Persona natural';
    valid = mod10Ok(ruc) && ruc.slice(10) !== '000';
  } else if (t === 6) {
    tipo = 'Entidad pública';
    valid = mod11Digit(ruc, [3, 2, 7, 6, 5, 4, 3, 2]) === Number(ruc[8]) && ruc.slice(9) !== '0000';
  } else if (t === 9) {
    tipo = 'Sociedad privada';
    valid = mod11Digit(ruc, [4, 3, 2, 7, 6, 5, 4, 3, 2]) === Number(ruc[9]) && ruc.slice(10) !== '000';
  } else {
    tipo = 'No reconocido';
  }
  return { valid, tipo, provincia: prov };
}

const COMPROBANTES: Record<string, string> = {
  '01': 'Factura',
  '03': 'Liquidación de compra',
  '04': 'Nota de crédito',
  '05': 'Nota de débito',
  '06': 'Guía de remisión',
  '07': 'Comprobante de retención',
};

/** Dígito verificador de la clave de acceso (módulo 11, pesos 2 a 7 de derecha a izquierda). */
function claveDigit(first48: string): number {
  let sum = 0;
  let w = 2;
  for (let i = first48.length - 1; i >= 0; i--) {
    sum += Number(first48[i]) * w;
    w = w === 7 ? 2 : w + 1;
  }
  const r = 11 - (sum % 11);
  return r === 11 ? 0 : r === 10 ? 1 : r;
}

function claveInfo(v: string): DataInfo {
  const dd = v.slice(0, 2);
  const mm = v.slice(2, 4);
  const yyyy = v.slice(4, 8);
  const d = new Date(Number(yyyy), Number(mm) - 1, Number(dd));
  const fechaOk = d.getFullYear() === Number(yyyy) && d.getMonth() === Number(mm) - 1 && d.getDate() === Number(dd);
  const tipo = COMPROBANTES[v.slice(8, 10)] ?? `Tipo ${v.slice(8, 10)}`;
  const ruc = v.slice(10, 23);
  const amb = v[23] === '2' ? 'Producción' : v[23] === '1' ? 'Pruebas' : 'No reconocido';
  const num = `${v.slice(24, 27)}-${v.slice(27, 30)}-${v.slice(30, 39)}`;
  const valid = claveDigit(v.slice(0, 48)) === Number(v[48]);
  const r = checkRuc(ruc);
  const lines = [
    `${tipo} N.º ${num}`,
    `Emitida el ${fechaOk ? `${dd}/${mm}/${yyyy}` : 'fecha no válida'} · ambiente ${amb.toLowerCase()}`,
    `RUC del emisor: ${maskValue(ruc)}${r ? (r.valid ? ' (válido)' : ' (no cuadra su dígito verificador)') : ''}`,
    valid ? 'La clave de acceso es válida (dígito verificador correcto).' : 'La clave de acceso NO cuadra con su dígito verificador: revisa que esté completa.',
  ];
  return { kind: 'clave', value: v, title: 'Clave de acceso', lines, valid: valid && fechaOk };
}

function rucInfo(v: string): DataInfo {
  const r = checkRuc(v)!;
  const lines = [
    `${r.tipo}${r.provincia ? ` · ${r.provincia}` : ''}`,
    r.valid
      ? 'El RUC es válido (dígito verificador correcto).'
      : 'El RUC no cuadra con su dígito verificador: revísalo (algunos RUC antiguos son excepciones).',
  ];
  return { kind: 'ruc', value: v, title: 'RUC', lines, valid: r.valid };
}

function daiInfo(v: string): DataInfo {
  const [dist, anio, reg, sec] = v.split('-');
  const lines = [`Distrito ${dist} · año ${anio} · régimen ${reg}${reg === '10' ? ' (importación a consumo)' : ''}`, `Secuencial ${sec}`];
  return { kind: 'dai', value: v, title: 'Declaración aduanera (DAI)', lines };
}

/** "$1.234,56", "$ 1,234.56", "$45" → "1234.56" (null si no es un monto claro). */
export function parseMonto(text: string): string | null {
  const m = /^\$\s?(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)$/.exec(text.trim());
  if (!m) return null;
  const raw = m[1];
  const last = Math.max(raw.lastIndexOf('.'), raw.lastIndexOf(','));
  // Tras el último separador: 1 o 2 dígitos son decimales; 3 dígitos son miles
  const hasDec = last >= 0 && raw.length - last - 1 <= 2;
  const intPart = (hasDec ? raw.slice(0, last) : raw).replace(/[.,]/g, '');
  const dec = hasDec ? raw.slice(last + 1) : '';
  return dec ? `${intPart}.${dec.padEnd(2, '0')}` : intPart;
}

function montoInfo(v: string): DataInfo {
  const n = Number(v);
  const fmt = n.toLocaleString('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return { kind: 'monto', value: v, title: 'Monto', lines: [`USD ${fmt}`] };
}

/** Reconoce el dato de un texto marcado. Devuelve null si no es ninguno de los conocidos. */
export function detectar(text: string): DataInfo | null {
  const t = text.trim();
  if (!t || t.length > 80) return null;
  if (/^\d{3}-\d{4}-\d{2}-\d{6,8}$/.test(t)) return daiInfo(t);
  const monto = parseMonto(t);
  if (monto) return montoInfo(monto);
  if (/^[\d\s.\-]+$/.test(t)) {
    const d = digitsOnly(t);
    if (/^\d{49}$/.test(d)) return claveInfo(d);
    if (/^\d{13}$/.test(d)) return rucInfo(d);
  }
  return null;
}
