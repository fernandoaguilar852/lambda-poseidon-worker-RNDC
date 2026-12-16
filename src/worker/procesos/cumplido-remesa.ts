import {
  avanzarPorCumplidosRemesa,
  faltantesCumplidoRemesa,
  invalido,
  noEncontrado,
  variablesCumplidoRemesa,
  type CumplidoRemesa,
  type Remesa,
  type Repos,
} from '@poseidon/core';
import type { Cierre, Proceso } from '../proceso.js';

async function leerCumplido(r: Repos, id: string, opts: { bloquear?: boolean } = {}): Promise<CumplidoRemesa> {
  const cumplido = await r.cumplidosRemesa.get(id, opts);
  if (!cumplido) throw noEncontrado('Cumplido de remesa no encontrado');
  return cumplido;
}

/** Bloqueo en el orden de la API: viaje → remesa → cumplido. Null si el cumplido o su remesa no existen. */
async function bloquear(r: Repos, id: string): Promise<{ cumplido: CumplidoRemesa; remesa: Remesa } | null> {
  const previo = await r.cumplidosRemesa.get(id);
  if (!previo) return null;
  const sinBloqueo = await r.remesas.get(previo.remesaId);
  if (sinBloqueo?.viajeId) await r.viajes.get(sinBloqueo.viajeId, { bloquear: true });
  const remesa = await r.remesas.get(previo.remesaId, { bloquear: true });
  const cumplido = await r.cumplidosRemesa.get(id, { bloquear: true });
  return remesa && cumplido ? { cumplido, remesa } : null;
}

/** Un cumplido en cola no se puede editar, así que lo que se lee ahora es lo que se envía. */
const enCola = (c: CumplidoRemesa) => c.estado === 'EN_COLA';

/** Proceso 5: registra el cumplido de una remesa radicada. */
export const sincronizarCumplidoRemesa: Proceso = async (ctx) => {
  const { job, enTenant, llamar } = ctx;
  const envio = await enTenant(async (r) => {
    const cumplido = await leerCumplido(r, job.documentoId);
    // Ya radicado, devuelto a borrador o anulado: no hay nada que enviar.
    if (!enCola(cumplido)) return null;
    const remesa = await r.remesas.get(cumplido.remesaId);
    if (!remesa) throw noEncontrado('Remesa no encontrada');
    if (remesa.estado !== 'RADICADO') throw invalido('La remesa no está radicada');
    const faltan = faltantesCumplidoRemesa(cumplido);
    if (faltan.length) throw invalido(`Faltan datos para registrar en el RNDC: ${faltan.join(', ')}`);
    let motivoCodigo: string | null = null;
    if (cumplido.tipo === 'SUSPENSION') {
      motivoCodigo = await r.catalogos.codigo('motivo_suspension', cumplido.motivoSuspension!);
      if (!motivoCodigo) throw invalido(`El motivo de suspensión «${cumplido.motivoSuspension}» no tiene código en el catálogo motivo_suspension`);
    }
    const { nit } = await r.tenant();
    return { variables: variablesCumplidoRemesa(nit, remesa, cumplido, motivoCodigo), nit, consecutivo: remesa.consecutivo };
  });
  if (!envio) return async () => 'listo';

  // Sin duplicados: si el RNDC ya lo tiene (un envío anterior cuya respuesta se perdió), se adopta su radicado.
  const encontrados = await llamar((rndc) =>
    rndc.consultar({
      procesoid: 5,
      campos: ['CONSECUTIVOREMESA', 'INGRESOID'],
      documento: { NUMNITEMPRESATRANSPORTE: envio.nit, CONSECUTIVOREMESA: `'${envio.consecutivo}'` },
    }),
  );
  // Solo se adopta el documento con ese consecutivo: si el RNDC relajara el filtro, no se toma el de otra remesa.
  const existente = encontrados.find((d) => d.consecutivoremesa === envio.consecutivo);
  const ingresoid = existente?.ingresoid ?? (await llamar((rndc) => rndc.registrar({ procesoid: 5, variables: envio.variables }))).ingresoid;
  const radicado = Number(ingresoid);
  if (!Number.isSafeInteger(radicado) || radicado <= 0) throw new Error('El RNDC devolvió un radicado que no es un número entero');
  return radicada(job.documentoId, radicado);
};

const radicada =
  (id: string, radicado: number): Cierre =>
  async (r) => {
    const bloqueados = await bloquear(r, id);
    if (bloqueados && enCola(bloqueados.cumplido)) {
      await r.cumplidosRemesa.update(id, { estado: 'RADICADO', radicado, radicadoAt: new Date().toISOString(), rndcError: null });
      if (bloqueados.remesa.viajeId) await avanzarPorCumplidosRemesa(r, bloqueados.remesa.viajeId);
    }
    return 'listo';
  };

/** El job terminó sin radicar (rechazo o intentos agotados): el cumplido queda rechazado con el motivo. */
export async function rechazarCumplidoRemesa(r: Repos, id: string, mensaje: string): Promise<void> {
  const bloqueados = await bloquear(r, id);
  if (!bloqueados || !enCola(bloqueados.cumplido)) return;
  await r.cumplidosRemesa.update(id, { estado: 'RECHAZADO', rndcError: mensaje });
  if (bloqueados.remesa.viajeId) await avanzarPorCumplidosRemesa(r, bloqueados.remesa.viajeId);
}
