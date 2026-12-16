import { createHash } from 'node:crypto';
import { noEncontrado, invalido } from './errors.js';
import type { Catalogos, Cond, Store } from './ports.js';

export async function obtener<T extends { id: string }>(
  store: Store<T>,
  id: string,
  nombre: string,
  opts?: { bloquear?: boolean },
): Promise<T> {
  const fila = await store.get(id, opts);
  if (!fila) throw noEncontrado(`${nombre} no encontrado`);
  return fila;
}

export async function obtenerActivo<T extends { id: string; activo: boolean }>(
  store: Store<T>,
  id: string,
  nombre: string,
): Promise<T> {
  const fila = await obtener(store, id, nombre);
  if (!fila.activo) throw invalido(`${nombre} está inactivo`);
  return fila;
}

/** Quita las claves `undefined`: en una edición parcial significan "no cambiar". */
export function definidos<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** campo → categoría del catálogo RNDC */
export type MapaCatalogo = Record<string, string>;

/** Traduce los alias recibidos por la API a códigos RNDC (D10). */
export async function codificar<T extends object>(catalogos: Catalogos, datos: T, mapa: MapaCatalogo): Promise<T> {
  const salida = { ...datos } as Record<string, unknown>;
  for (const [campo, categoria] of Object.entries(mapa)) {
    const valor = salida[campo];
    if (typeof valor !== 'string') continue;
    const codigo = await catalogos.codigo(categoria, valor);
    if (codigo === null) throw invalido(`${campo}: "${valor}" no existe en el catálogo ${categoria}`);
    salida[campo] = codigo;
  }
  return salida as T;
}

export async function decodificar<T extends object>(catalogos: Catalogos, filas: T[], mapa: MapaCatalogo): Promise<T[]> {
  const cache = new Map<string, string>();
  const salida: T[] = [];
  for (const fila of filas) {
    const copia = { ...fila } as Record<string, unknown>;
    for (const [campo, categoria] of Object.entries(mapa)) {
      const codigo = copia[campo];
      if (typeof codigo !== 'string') continue;
      const clave = `${categoria}:${codigo}`;
      let alias = cache.get(clave);
      if (alias === undefined) {
        alias = (await catalogos.alias(categoria, codigo)) ?? codigo;
        cache.set(clave, alias);
      }
      copia[campo] = alias;
    }
    salida.push(copia as T);
  }
  return salida;
}

export async function validarMunicipios(catalogos: Catalogos, ...codigos: (string | null | undefined)[]): Promise<void> {
  for (const c of codigos) {
    if (c && !(await catalogos.existeMunicipio(c))) throw invalido(`Municipio ${c} no existe en el catálogo`);
  }
}

/** Huella estable de los datos enviados al RNDC; el worker guarda la misma al sincronizar. */
export function huella(datos: Record<string, unknown>): string {
  const orden = Object.keys(datos)
    .sort()
    .map((k) => [k, datos[k] ?? null]);
  return createHash('sha256').update(JSON.stringify(orden)).digest('hex');
}

/** Rango de fechas calendario de Colombia sobre una columna con hora. */
export function rangoFechaHora<T>(campo: keyof T & string, desde?: string, hasta?: string): Cond<T>[] {
  const conds: Cond<T>[] = [];
  if (desde) conds.push({ campo, op: 'gte', valor: `${desde}T00:00:00-05:00` });
  if (hasta) conds.push({ campo, op: 'lte', valor: `${hasta}T23:59:59.999-05:00` });
  return conds;
}

export function igualdades<T>(filtros: Partial<Record<keyof T & string, unknown>>): Cond<T>[] {
  return (Object.entries(filtros) as [keyof T & string, unknown][])
    .filter(([, v]) => v !== undefined)
    .map(([campo, valor]) => ({ campo, op: 'eq', valor }));
}
