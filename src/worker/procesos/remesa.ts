import {
  avanzarPorRemesas,
  conflicto,
  faltantesRemesa,
  invalido,
  noEncontrado,
  variablesRemesa,
  type ParteRemesa,
  type Remesa,
  type Repos,
} from '@poseidon/core';
import type { Cierre, Proceso } from '../proceso.js';
import { asegurarTerceros } from './maestros.js';
import { leerTercero } from './tercero.js';

async function leerRemesa(r: Repos, id: string, opts: { bloquear?: boolean } = {}): Promise<Remesa> {
  const remesa = await r.remesas.get(id, opts);
  if (!remesa) throw noEncontrado('Remesa no encontrada');
  return remesa;
}

/** Bloqueo en el orden de la API: viaje → remesas → manifiesto. Null si la remesa no existe. */
async function bloquear(r: Repos, id: string): Promise<Remesa | null> {
  const previa = await r.remesas.get(id);
  if (!previa) return null;
  if (previa.viajeId) await r.viajes.get(previa.viajeId, { bloquear: true });
  return r.remesas.get(id, { bloquear: true });
}

async function parte(r: Repos, rol: string, terceroId: string, sedeId: string): Promise<ParteRemesa> {
  const { tercero } = await leerTercero(r, terceroId);
  const sede = await r.sedes.get(sedeId);
  if (!tercero.activo) throw conflicto(`${rol}: el tercero está inactivo`);
  if (!sede || sede.terceroId !== terceroId) throw invalido(`${rol}: la sede no pertenece al tercero`);
  if (!sede.activo) throw conflicto(`${rol}: la sede está inactiva`);
  return { tercero, sede };
}

/** Una remesa en cola no se puede editar, así que lo que se lee ahora es lo que se envía. */
const enCola = (remesa: Remesa) => remesa.estado === 'EN_COLA';

/** Proceso 3: registra la remesa, enviando antes remitente, destinatario y propietario de la carga si hace falta. */
export const sincronizarRemesa: Proceso = async (ctx) => {
  const { job, enTenant, llamar } = ctx;
  const inicial = await enTenant((r) => leerRemesa(r, job.documentoId));
  // Ya radicada, devuelta a borrador o anulada: no hay nada que enviar.
  if (!enCola(inicial)) return async () => 'listo';
  const faltan = faltantesRemesa(inicial);
  if (faltan.length) throw invalido(`Faltan datos para registrar en el RNDC: ${faltan.join(', ')}`);

  const maestros = await asegurarTerceros(ctx, [
    ['Remitente', inicial.remitenteId],
    ['Destinatario', inicial.destinatarioId],
    ['Propietario de la carga', inicial.propietarioCargaId ?? inicial.remitenteId],
  ]);
  if (maestros !== 'listo') return async () => maestros;

  const envio = await enTenant(async (r) => {
    const remesa = await leerRemesa(r, inicial.id);
    if (!enCola(remesa)) return null;
    const propietario = remesa.propietarioCargaId
      ? await parte(r, 'Propietario de la carga', remesa.propietarioCargaId, remesa.propietarioCargaSedeId!)
      : await parte(r, 'Propietario de la carga', remesa.remitenteId, remesa.remitenteSedeId);
    const partes = {
      remitente: await parte(r, 'Remitente', remesa.remitenteId, remesa.remitenteSedeId),
      destinatario: await parte(r, 'Destinatario', remesa.destinatarioId, remesa.destinatarioSedeId),
      propietario,
    };
    const { nit } = await r.tenant();
    return { variables: variablesRemesa(nit, remesa, partes), nit, consecutivo: remesa.consecutivo };
  });
  if (!envio) return async () => 'listo';

  // Sin duplicados: si el RNDC ya la tiene (un envío anterior cuya respuesta se perdió), se adopta su radicado.
  const encontradas = await llamar((rndc) =>
    rndc.consultar({
      procesoid: 3,
      campos: ['CONSECUTIVOREMESA', 'INGRESOID', 'CANTIDADCARGADA'],
      documento: { NUMNITEMPRESATRANSPORTE: envio.nit, CONSECUTIVOREMESA: `'${envio.consecutivo}'` },
    }),
  );
  // Solo se adopta el documento con ese consecutivo: si el RNDC relajara el filtro, no se toma el de otro.
  const existente = encontradas.find((d) => d.consecutivoremesa === envio.consecutivo);
  // Igual que en el manifiesto: el consecutivo solo basta si la cantidad cargada también coincide.
  // Un valor ausente o ilegible no es comparable: se adopta como antes. Se tolera el redondeo del RNDC.
  const cantidadRndc = Number(String(existente?.cantidadcargada ?? '').replace(',', '.'));
  const cantidadLocal = Number(envio.variables.CANTIDADCARGADA ?? 0);
  if (existente && String(existente.cantidadcargada ?? '').trim() !== '' && Number.isFinite(cantidadRndc) && Math.abs(cantidadRndc - cantidadLocal) > 0.5) {
    throw conflicto(`El RNDC ya tiene una remesa con el consecutivo ${envio.consecutivo} con otra cantidad; no es este documento`);
  }
  const ingresoid = existente?.ingresoid ?? (await llamar((rndc) => rndc.registrar({ procesoid: 3, variables: envio.variables }))).ingresoid;
  const radicado = Number(ingresoid);
  if (!Number.isSafeInteger(radicado) || radicado <= 0) throw new Error('El RNDC devolvió un radicado que no es un número entero');
  return radicada(inicial.id, radicado);
};

const radicada =
  (id: string, radicado: number): Cierre =>
  async (r) => {
    const remesa = await bloquear(r, id);
    if (remesa && enCola(remesa)) {
      await r.remesas.update(id, { estado: 'RADICADO', radicado, radicadoAt: new Date().toISOString(), rndcError: null });
      if (remesa.viajeId) await avanzarPorRemesas(r, remesa.viajeId);
    }
    return 'listo';
  };

/** El job terminó sin radicar (rechazo o intentos agotados): la remesa queda rechazada con el motivo. Si ya no existe, no hay nada que marcar. */
export async function rechazarRemesa(r: Repos, id: string, mensaje: string): Promise<void> {
  const remesa = await bloquear(r, id);
  if (!remesa || !enCola(remesa)) return;
  await r.remesas.update(id, { estado: 'RECHAZADO', rndcError: mensaje });
  if (remesa.viajeId) await avanzarPorRemesas(r, remesa.viajeId);
}
