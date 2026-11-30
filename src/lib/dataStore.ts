/**
 * Datos marcados en la página (RUC, clave de acceso, monto…): viven SOLO en memoria mientras el panel está abierto.
 * Nunca se guardan en el historial ni en el almacenamiento del navegador.
 */
const store = new Map<string, string>();
const MAX = 20;

export function holdData(ref: string, value: string): void {
  store.set(ref, value);
  while (store.size > MAX) {
    const first = store.keys().next().value;
    if (first === undefined) break;
    store.delete(first);
  }
}

export const getData = (ref: string): string | undefined => store.get(ref);
