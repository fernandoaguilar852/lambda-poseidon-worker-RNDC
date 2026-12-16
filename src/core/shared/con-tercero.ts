import type { Repos } from './ports.js';

/** Agrega el resumen del tercero a registros que lo extienden (conductor, cliente). */
export async function conTercero<T extends { terceroId: string }>(r: Repos, filas: T[]) {
  const terceros = filas.length
    ? await r.terceros.find([{ campo: 'id', op: 'in', valor: filas.map((f) => f.terceroId) }])
    : [];
  const porId = new Map(terceros.map((t) => [t.id, t]));
  return filas.map((f) => {
    const t = porId.get(f.terceroId)!;
    return { ...f, tercero: { tipoId: t.tipoId, numId: t.numId, nombre: t.nombre, primerApellido: t.primerApellido } };
  });
}

/** Ids de terceros cuyo nombre o documento coincide con `q`. */
export async function idsDeTerceros(r: Repos, q: string): Promise<string[]> {
  const filas = await r.terceros.find([
    { o: [{ campo: 'nombre', op: 'ilike', valor: q }, { campo: 'numId', op: 'ilike', valor: q }] },
  ]);
  return filas.map((t) => t.id);
}
