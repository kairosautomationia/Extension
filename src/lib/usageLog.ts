/**
 * Registro de uso: cada vez que un flujo corre con un dato marcado queda una línea (cuándo, qué dato —enmascarado—,
 * qué flujo y cómo terminó). Se guarda solo en este navegador. El dato completo nunca se registra.
 */
export interface UsageEntry {
  t: number;
  /** Tipo de dato: clave, ruc, dai, monto. */
  kind: string;
  /** Dato enmascarado (1790•••001). */
  masked: string;
  flow: string;
  host: string;
  result: 'ok' | 'fail';
  note?: string;
}

const KEY = 'hanzo.usageLog';
const MAX = 500;

export function loadUsage(): UsageEntry[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '[]') as unknown;
    return Array.isArray(raw) ? (raw.filter((x) => x && typeof x === 'object' && typeof (x as UsageEntry).t === 'number') as UsageEntry[]) : [];
  } catch {
    return [];
  }
}

export function addUsage(e: UsageEntry): void {
  try {
    const list = loadUsage();
    list.push({ ...e, flow: e.flow.slice(0, 60), host: e.host.slice(0, 120), note: e.note?.slice(0, 200) });
    localStorage.setItem(KEY, JSON.stringify(list.slice(-MAX)));
  } catch {
    /* sin almacenamiento: el registro es opcional */
  }
}

const cell = (v: string) => `"${v.replace(/"/g, '""').replace(/^[=+\-@\t\r]/, "'$&")}"`;

/** CSV (con BOM para que Excel respete las tildes). */
export function usageToCsv(list: UsageEntry[]): string {
  const head = ['Fecha', 'Dato', 'Valor (enmascarado)', 'Flujo', 'Sitio', 'Resultado', 'Nota'];
  const rows = list.map((e) =>
    [new Date(e.t).toLocaleString('es-EC'), e.kind, e.masked, e.flow, e.host, e.result === 'ok' ? 'Completo' : 'No terminó', e.note ?? ''].map(cell).join(','),
  );
  return '﻿' + [head.map(cell).join(','), ...rows].join('\r\n');
}
