import {
  anulacionAceptada,
  anulacionRechazada,
  invalido,
  noEncontrado,
  variablesAnulacionManifiesto,
  variablesAnulacionRemesa,
  type Repos,
} from '@poseidon/core';
import type { Cierre, Proceso } from '../proceso.js';

const TIPOS = {
  remesa: { proceso: 9, campo: 'CONSECUTIVOREMESA', catalogo: 'motivo_anulacion_remesa', variables: variablesAnulacionRemesa },
  manifiesto: { proceso: 32, campo: 'NUMMANIFIESTOCARGA', catalogo: 'motivo_anulacion_manifiesto', variables: variablesAnulacionManifiesto },
} as const;
type Tipo = keyof typeof TIPOS;

const almacen = (r: Repos, tipo: Tipo) => (tipo === 'remesa' ? r.remesas : r.manifiestos);

/** Bloqueo en el orden de la API: viaje → documento. */
async function bloquear(r: Repos, tipo: Tipo, id: string) {
  const previo = await almacen(r, tipo).get(id);
  if (!previo) return null;
  if (previo.viajeId) await r.viajes.get(previo.viajeId, { bloquear: true });
  return almacen(r, tipo).get(id, { bloquear: true });
}

const enviar =
  (tipo: Tipo): Proceso =>
  async ({ job, enTenant, llamar }) => {
    const t = TIPOS[tipo];
    const envio = await enTenant(async (r) => {
      const doc = await almacen(r, tipo).get(job.documentoId);
      if (!doc) throw noEncontrado('Documento no encontrado');
      // Ya anulado o sin trámite: no hay nada que enviar.
      if (doc.estado !== 'RADICADO' || doc.anulacionEstado !== 'PENDIENTE') return null;
      const codigo = await r.catalogos.codigo(t.catalogo, doc.anulacionMotivo!);
      if (!codigo) throw invalido(`El motivo «${doc.anulacionMotivo}» no tiene código en el catálogo ${t.catalogo}`);
      const { nit } = await r.tenant();
      return { nit, consecutivo: doc.consecutivo, variables: t.variables(nit, doc.consecutivo, codigo, doc.anulacionObservaciones!) };
    });
    if (!envio) return async () => 'listo';

    // Sin duplicados: si el RNDC ya registró la anulación (respuesta perdida), se adopta su radicado.
    const encontrados = await llamar((rndc) =>
      rndc.consultar({
        procesoid: t.proceso,
        campos: [t.campo, 'INGRESOID'],
        documento: { NUMNITEMPRESATRANSPORTE: envio.nit, [t.campo]: `'${envio.consecutivo}'` },
      }),
    );
    const existente = encontrados.find((d) => d[t.campo.toLowerCase()] === envio.consecutivo);
    if (existente && !existente.ingresoid) throw new Error('El RNDC tiene la anulación pero no devolvió su radicado');
    const ingresoid = existente?.ingresoid ?? (await llamar((rndc) => rndc.registrar({ procesoid: t.proceso, variables: envio.variables }))).ingresoid;
    const radicado = Number(ingresoid);
    if (!Number.isSafeInteger(radicado) || radicado <= 0) throw new Error('El RNDC devolvió un radicado que no es un número entero');
    return anulada(tipo, job.documentoId, radicado);
  };

const anulada =
  (tipo: Tipo, id: string, radicado: number): Cierre =>
  async (r) => {
    const doc = await bloquear(r, tipo, id);
    if (doc?.estado === 'RADICADO' && doc.anulacionEstado === 'PENDIENTE') await anulacionAceptada(r, tipo, id, radicado);
    return 'listo';
  };

/** El job terminó sin anular (rechazo o intentos agotados). */
const rechazar = (tipo: Tipo) => async (r: Repos, id: string, mensaje: string) => {
  const doc = await bloquear(r, tipo, id);
  if (doc?.anulacionEstado === 'PENDIENTE') await anulacionRechazada(r, tipo, id, mensaje);
};

export const sincronizarAnulacionRemesa = enviar('remesa');
export const sincronizarAnulacionManifiesto = enviar('manifiesto');
export const rechazarAnulacionRemesa = rechazar('remesa');
export const rechazarAnulacionManifiesto = rechazar('manifiesto');
