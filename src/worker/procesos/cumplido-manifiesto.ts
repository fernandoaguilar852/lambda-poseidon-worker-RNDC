import {
  avanzarPorCumplidoManifiesto,
  faltantesCumplidoManifiesto,
  invalido,
  noEncontrado,
  variablesCumplidoManifiesto,
  conflicto,
  type CumplidoManifiesto,
  type Manifiesto,
  type Repos,
} from '@poseidon/core';
import type { Cierre, Proceso } from '../proceso.js';

async function leerCumplido(r: Repos, id: string): Promise<CumplidoManifiesto> {
  const cumplido = await r.cumplidosManifiesto.get(id);
  if (!cumplido) throw noEncontrado('Cumplido de manifiesto no encontrado');
  return cumplido;
}

/** Bloqueo en el orden de la API: viaje → manifiesto → cumplido. Null si el cumplido o su manifiesto no existen. */
async function bloquear(r: Repos, id: string): Promise<{ cumplido: CumplidoManifiesto; manifiesto: Manifiesto } | null> {
  const previo = await r.cumplidosManifiesto.get(id);
  if (!previo) return null;
  const sinBloqueo = await r.manifiestos.get(previo.manifiestoId);
  if (sinBloqueo?.viajeId) await r.viajes.get(sinBloqueo.viajeId, { bloquear: true });
  const manifiesto = await r.manifiestos.get(previo.manifiestoId, { bloquear: true });
  const cumplido = await r.cumplidosManifiesto.get(id, { bloquear: true });
  return manifiesto && cumplido ? { cumplido, manifiesto } : null;
}

const enCola = (c: CumplidoManifiesto) => c.estado === 'EN_COLA';

/** Proceso 6: registra el cumplido de un manifiesto radicado cuyas remesas ya están cumplidas. */
export const sincronizarCumplidoManifiesto: Proceso = async (ctx) => {
  const { job, enTenant, llamar } = ctx;
  const envio = await enTenant(async (r) => {
    const cumplido = await leerCumplido(r, job.documentoId);
    // Ya radicado, devuelto a borrador o anulado: no hay nada que enviar.
    if (!enCola(cumplido)) return null;
    const manifiesto = await r.manifiestos.get(cumplido.manifiestoId);
    if (!manifiesto) throw noEncontrado('Manifiesto no encontrado');
    if (manifiesto.estado !== 'RADICADO') throw invalido('El manifiesto no está radicado');
    const vinculos = await r.manifiestoRemesas.find([{ campo: 'manifiestoId', op: 'eq', valor: manifiesto.id }]);
    const remesas = await r.remesas.find([{ campo: 'id', op: 'in', valor: vinculos.map((v) => v.remesaId) }]);
    const cumplidos = await r.cumplidosRemesa.find([{ campo: 'remesaId', op: 'in', valor: remesas.map((x) => x.id) }]);
    const sinCumplir = remesas.filter((x) => !cumplidos.some((c) => c.remesaId === x.id && c.estado === 'RADICADO'));
    if (!remesas.length || sinCumplir.length) {
      throw conflicto(`Faltan cumplidos de remesa por radicar: ${sinCumplir.map((x) => x.consecutivo).join(', ') || 'el manifiesto no tiene remesas'}`);
    }
    const faltan = faltantesCumplidoManifiesto(cumplido);
    if (faltan.length) throw invalido(`Faltan datos para registrar en el RNDC: ${faltan.join(', ')}`);
    const { nit } = await r.tenant();
    return { nit, consecutivo: manifiesto.consecutivo, variables: variablesCumplidoManifiesto(nit, manifiesto, cumplido) };
  });
  if (!envio) return async () => 'listo';

  // Sin duplicados: si el RNDC ya lo tiene (un envío anterior cuya respuesta se perdió), se adopta su radicado.
  const encontrados = await llamar((rndc) =>
    rndc.consultar({
      procesoid: 6,
      campos: ['NUMMANIFIESTOCARGA', 'INGRESOID'],
      documento: { NUMNITEMPRESATRANSPORTE: envio.nit, NUMMANIFIESTOCARGA: `'${envio.consecutivo}'` },
    }),
  );
  // Solo se adopta el documento con ese consecutivo: si el RNDC relajara el filtro, no se toma el de otro manifiesto.
  const existente = encontrados.find((d) => d.nummanifiestocarga === envio.consecutivo);
  if (existente && !existente.ingresoid) throw new Error('El RNDC tiene el cumplido pero no devolvió su radicado');
  const ingresoid = existente?.ingresoid ?? (await llamar((rndc) => rndc.registrar({ procesoid: 6, variables: envio.variables }))).ingresoid;
  const radicado = Number(ingresoid);
  if (!Number.isSafeInteger(radicado) || radicado <= 0) throw new Error('El RNDC devolvió un radicado que no es un número entero');
  return radicada(job.documentoId, radicado);
};

const radicada =
  (id: string, radicado: number): Cierre =>
  async (r) => {
    const bloqueados = await bloquear(r, id);
    if (bloqueados && enCola(bloqueados.cumplido)) {
      await r.cumplidosManifiesto.update(id, { estado: 'RADICADO', radicado, radicadoAt: new Date().toISOString(), rndcError: null });
      if (bloqueados.manifiesto.viajeId) await avanzarPorCumplidoManifiesto(r, bloqueados.manifiesto.viajeId, true);
    }
    return 'listo';
  };

/** El job terminó sin radicar (rechazo o intentos agotados): el cumplido queda rechazado con el motivo. */
export async function rechazarCumplidoManifiesto(r: Repos, id: string, mensaje: string): Promise<void> {
  const bloqueados = await bloquear(r, id);
  if (!bloqueados || !enCola(bloqueados.cumplido)) return;
  await r.cumplidosManifiesto.update(id, { estado: 'RECHAZADO', rndcError: mensaje });
  if (bloqueados.manifiesto.viajeId) await avanzarPorCumplidoManifiesto(r, bloqueados.manifiesto.viajeId, false);
}
