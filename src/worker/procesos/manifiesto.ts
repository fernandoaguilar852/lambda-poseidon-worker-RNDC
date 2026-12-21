import {
  avanzarPorManifiesto,
  conflicto,
  faltantesManifiesto,
  invalido,
  noEncontrado,
  variablesManifiesto,
  type Manifiesto,
  type PartesManifiesto,
  type Repos,
} from '@poseidon/core';
import type { Cierre, Proceso } from '../proceso.js';
import { asegurarTerceros } from './maestros.js';
import { leerTercero } from './tercero.js';
import { asegurarVehiculos } from './vehiculo.js';

async function leerManifiesto(r: Repos, id: string, opts: { bloquear?: boolean } = {}): Promise<Manifiesto> {
  const manifiesto = await r.manifiestos.get(id, opts);
  if (!manifiesto) throw noEncontrado('Manifiesto no encontrado');
  return manifiesto;
}

/** Bloqueo en el orden de la API: viaje → remesas → manifiesto. Null si el manifiesto no existe. */
async function bloquear(r: Repos, id: string): Promise<Manifiesto | null> {
  const previo = await r.manifiestos.get(id);
  if (!previo) return null;
  if (previo.viajeId) await r.viajes.get(previo.viajeId, { bloquear: true });
  return r.manifiestos.get(id, { bloquear: true });
}

const enCola = (m: Manifiesto) => m.estado === 'EN_COLA';

async function tercero(r: Repos, rol: string, id: string) {
  const { tercero: t } = await leerTercero(r, id);
  if (!t.activo) throw conflicto(`${rol}: el tercero está inactivo`);
  return t;
}

async function vehiculo(r: Repos, rol: string, id: string) {
  const v = await r.vehiculos.get(id);
  if (!v) throw noEncontrado(`${rol}: vehículo no encontrado`);
  if (!v.activo) throw conflicto(`${rol}: el vehículo está inactivo`);
  return v;
}

async function conductor(r: Repos, rol: string, id: string) {
  const c = await r.conductores.get(id);
  if (!c) throw noEncontrado(`${rol}: conductor no encontrado`);
  return { conductor: c, tercero: await tercero(r, rol, c.terceroId) };
}

/** Proceso 4: registra el manifiesto, enviando antes titular, conductores, vehículos y sus terceros si hace falta. */
export const sincronizarManifiesto: Proceso = async (ctx) => {
  const { job, enTenant, llamar } = ctx;
  const inicial = await enTenant((r) => leerManifiesto(r, job.documentoId));
  // Ya radicado, devuelto a borrador o anulado: no hay nada que enviar.
  if (!enCola(inicial)) return async () => 'listo';
  const faltan = faltantesManifiesto(inicial);
  if (faltan.length) throw invalido(`Faltan datos para registrar en el RNDC: ${faltan.join(', ')}`);

  const terceros = await enTenant(async (r) => ({
    conductor: (await conductor(r, 'Conductor', inicial.conductorId)).tercero.id,
    conductor2: inicial.conductor2Id ? (await conductor(r, 'Segundo conductor', inicial.conductor2Id)).tercero.id : null,
  }));
  const maestros = await asegurarTerceros(ctx, [
    ['Titular', inicial.titularId],
    ['Conductor', terceros.conductor],
    ...(terceros.conductor2 ? ([['Segundo conductor', terceros.conductor2]] as [string, string][]) : []),
  ]);
  if (maestros !== 'listo') return async () => maestros;
  const vehiculos = await asegurarVehiculos(ctx, [
    ['Vehículo', inicial.vehiculoId],
    ...(inicial.remolqueId ? ([['Remolque', inicial.remolqueId]] as [string, string][]) : []),
  ]);
  if (vehiculos !== 'listo') return async () => vehiculos;

  const envio = await enTenant(async (r) => {
    const manifiesto = await leerManifiesto(r, inicial.id);
    if (!enCola(manifiesto)) return null;
    const vinculos = await r.manifiestoRemesas.find([{ campo: 'manifiestoId', op: 'eq', valor: manifiesto.id }], [{ campo: 'orden' }]);
    const remesas = await r.remesas.find([{ campo: 'id', op: 'in', valor: vinculos.map((v) => v.remesaId) }]);
    const sinRadicar = remesas.filter((x) => x.estado !== 'RADICADO');
    if (!remesas.length || remesas.length !== vinculos.length) throw conflicto('El manifiesto no tiene remesas');
    if (sinRadicar.length) throw conflicto(`Faltan remesas por radicar: ${sinRadicar.map((x) => x.consecutivo).join(', ')}`);
    const veh = await vehiculo(r, 'Vehículo', manifiesto.vehiculoId);
    const partes: PartesManifiesto = {
      titular: await tercero(r, 'Titular', manifiesto.titularId),
      conductor: (await conductor(r, 'Conductor', manifiesto.conductorId)).tercero,
      conductor2: manifiesto.conductor2Id ? (await conductor(r, 'Segundo conductor', manifiesto.conductor2Id)).tercero : null,
      vehiculo: veh,
      remolque: manifiesto.remolqueId ? await vehiculo(r, 'Remolque', manifiesto.remolqueId) : null,
      tenedor: await tercero(r, 'Tenedor', veh.tenedorId!),
      remesas: vinculos.map((v) => remesas.find((x) => x.id === v.remesaId)!.consecutivo),
    };
    const { nit } = await r.tenant();
    return { nit, consecutivo: manifiesto.consecutivo, variables: variablesManifiesto(nit, manifiesto, partes) };
  });
  if (!envio) return async () => 'listo';

  const consultar = () =>
    llamar((rndc) =>
      rndc.consultar({
        procesoid: 4,
        campos: ['NUMMANIFIESTOCARGA', 'INGRESOID', 'SEGURIDADQR'],
        documento: { NUMNITEMPRESATRANSPORTE: envio.nit, NUMMANIFIESTOCARGA: `'${envio.consecutivo}'` },
      }),
    );
  // Solo se adopta el documento con ese consecutivo: si el RNDC relajara el filtro, no se toma el de otro.
  const delConsecutivo = (docs: Awaited<ReturnType<typeof consultar>>) => docs.find((d) => d.nummanifiestocarga === envio.consecutivo);
  // Sin duplicados: si el RNDC ya lo tiene (un envío anterior cuya respuesta se perdió), se adopta su radicado.
  let documento = delConsecutivo(await consultar());
  if (documento) {
    // El consecutivo existe en el RNDC: solo se adopta si es de esta misma operación (misma placa).
    const placaRndc = await llamar((rndc) =>
      rndc.consultar({
        procesoid: 4,
        campos: ['NUMMANIFIESTOCARGA', 'NUMPLACA'],
        documento: { NUMNITEMPRESATRANSPORTE: envio.nit, NUMMANIFIESTOCARGA: `'${envio.consecutivo}'` },
      }),
    ).then((docs) => String(docs.find((d) => d.nummanifiestocarga === envio.consecutivo)?.numplaca ?? '').trim().toUpperCase());
    const placaNuestra = String(envio.variables.NUMPLACA ?? '').trim().toUpperCase();
    if (placaRndc && placaRndc !== placaNuestra) {
      throw conflicto(`El consecutivo ${envio.consecutivo} ya existe en el RNDC con otra placa (${placaRndc}); no es este manifiesto (${placaNuestra})`);
    }
  }
  let ingresoid = documento?.ingresoid;
  // Existe pero sin radicado: registrarlo daría duplicado; se reintenta la consulta más tarde.
  if (documento && !ingresoid) throw new Error('El RNDC tiene el manifiesto pero no devolvió su radicado');
  if (!ingresoid) {
    ingresoid = (await llamar((rndc) => rndc.registrar({ procesoid: 4, variables: envio.variables }))).ingresoid;
    // El código QR del manifiesto sale de la consulta; si falla, no se repite el registro.
    documento = await consultar().then(delConsecutivo, () => undefined);
  }
  const radicado = Number(ingresoid);
  if (!Number.isSafeInteger(radicado) || radicado <= 0) throw new Error('El RNDC devolvió un radicado que no es un número entero');
  return radicada(inicial.id, radicado, documento?.seguridadqr || null);
};

const radicada =
  (id: string, radicado: number, seguridadQr: string | null): Cierre =>
  async (r) => {
    const manifiesto = await bloquear(r, id);
    if (manifiesto && enCola(manifiesto)) {
      await r.manifiestos.update(id, { estado: 'RADICADO', radicado, radicadoAt: new Date().toISOString(), seguridadQr, rndcError: null });
      if (manifiesto.viajeId) await avanzarPorManifiesto(r, manifiesto.viajeId, true);
    }
    return 'listo';
  };

/** El job terminó sin radicar (rechazo o intentos agotados): el manifiesto queda rechazado con el motivo. */
export async function rechazarManifiesto(r: Repos, id: string, mensaje: string): Promise<void> {
  const manifiesto = await bloquear(r, id);
  if (!manifiesto || !enCola(manifiesto)) return;
  await r.manifiestos.update(id, { estado: 'RECHAZADO', rndcError: mensaje });
  if (manifiesto.viajeId) await avanzarPorManifiesto(r, manifiesto.viajeId, false);
}
