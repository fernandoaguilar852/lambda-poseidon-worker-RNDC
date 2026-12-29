import { ManifiestoService } from '../manifiestos/service.js';
import { DomainError } from '../shared/errors.js';
import type { Repos } from '../shared/ports.js';

/**
 * Avance del estado del viaje cuando se cierra un documento suyo. El viaje debe estar bloqueado antes de
 * llamarlas (orden de la API: viaje → remesas → manifiesto): todos los cierres lo toman primero, así que
 * se ejecutan de a uno y ven el estado de los demás.
 */

/** Después de radicar o rechazar una remesa del viaje. */
export async function avanzarPorRemesas(r: Repos, viajeId: string): Promise<void> {
  const viaje = await r.viajes.get(viajeId);
  if (viaje?.estado !== 'REMESA_PENDIENTE') return;
  const remesas = await r.remesas.find([
    { campo: 'viajeId', op: 'eq', valor: viajeId },
    { campo: 'estado', op: 'ne', valor: 'ANULADO' },
  ]);
  if (remesas.some((x) => x.estado === 'RECHAZADO')) {
    await r.viajes.update(viajeId, { estado: 'ERROR_RNDC', estadoAntesError: 'REMESA_PENDIENTE' });
    return;
  }
  if (!remesas.length || remesas.some((x) => x.estado !== 'RADICADO')) return;

  // Todas radicadas: el manifiesto debe amparar exactamente esas remesas.
  const [previo] = await r.manifiestos.find([
    { campo: 'viajeId', op: 'eq', valor: viajeId },
    { campo: 'estado', op: 'ne', valor: 'ANULADO' },
  ]);
  const manifiesto = previo && (await r.manifiestos.get(previo.id, { bloquear: true }));
  if (!manifiesto || !['BORRADOR', 'RECHAZADO'].includes(manifiesto.estado)) {
    await r.viajes.update(viajeId, { estado: 'ERROR_RNDC', estadoAntesError: 'REMESA_RADICADA' });
    return;
  }
  const servicio = new ManifiestoService(r);
  try {
    await servicio.exigirRemesasDelViaje(manifiesto.id, viajeId);
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    await r.manifiestos.update(manifiesto.id, { estado: 'RECHAZADO', rndcError: error.message });
    await r.viajes.update(viajeId, { estado: 'ERROR_RNDC', estadoAntesError: 'REMESA_RADICADA' });
    return;
  }
  await r.manifiestos.update(manifiesto.id, { estado: 'BORRADOR', rndcError: null });
  try {
    await servicio.radicar(manifiesto.id);
  } catch (error) {
    // Que el manifiesto no pueda encolarse no deshace el registro de la remesa en el RNDC.
    if (!(error instanceof DomainError)) throw error;
    await r.manifiestos.update(manifiesto.id, { estado: 'RECHAZADO', rndcError: error.message });
    await r.viajes.update(viajeId, { estado: 'ERROR_RNDC', estadoAntesError: 'REMESA_RADICADA' });
    return;
  }
  await r.viajes.update(viajeId, { estado: 'MANIFIESTO_PENDIENTE', estadoAntesError: null });
}

/** Después de radicar o rechazar el manifiesto del viaje. */
export async function avanzarPorManifiesto(r: Repos, viajeId: string, radicado: boolean): Promise<void> {
  const viaje = await r.viajes.get(viajeId);
  if (viaje?.estado !== 'MANIFIESTO_PENDIENTE') return;
  await r.viajes.update(
    viajeId,
    radicado ? { estado: 'MANIFIESTO_RADICADO', estadoAntesError: null } : { estado: 'ERROR_RNDC', estadoAntesError: 'MANIFIESTO_PENDIENTE' },
  );
}

/**
 * Después de radicar o rechazar el cumplido de una remesa del viaje. Si todas quedaron cumplidas, el viaje pasa a
 * `REMESA_CUMPLIDA` y el cumplido del manifiesto guardado en borrador se encola. Un rechazo deja el viaje en error.
 */
export async function avanzarPorCumplidosRemesa(r: Repos, viajeId: string): Promise<void> {
  const viaje = await r.viajes.get(viajeId);
  if (viaje?.estado !== 'MANIFIESTO_RADICADO') return;
  const remesas = await r.remesas.find([
    { campo: 'viajeId', op: 'eq', valor: viajeId },
    { campo: 'estado', op: 'ne', valor: 'ANULADO' },
  ]);
  if (!remesas.length) return;
  const cumplidos = await r.cumplidosRemesa.find([{ campo: 'remesaId', op: 'in', valor: remesas.map((x) => x.id) }]);
  if (cumplidos.some((c) => c.estado === 'RECHAZADO')) {
    await r.viajes.update(viajeId, { estado: 'ERROR_RNDC', estadoAntesError: 'MANIFIESTO_RADICADO' });
    return;
  }
  const todas = remesas.every((x) => cumplidos.some((c) => c.remesaId === x.id && c.estado === 'RADICADO'));
  if (!todas) return;
  await r.viajes.update(viajeId, { estado: 'REMESA_CUMPLIDA', estadoAntesError: null });

  const [manifiesto] = await r.manifiestos.find([
    { campo: 'viajeId', op: 'eq', valor: viajeId },
    { campo: 'estado', op: 'ne', valor: 'ANULADO' },
  ]);
  const [cumplido] = manifiesto ? await r.cumplidosManifiesto.find([{ campo: 'manifiestoId', op: 'eq', valor: manifiesto.id }]) : [];
  // Sin cumplido del manifiesto guardado no hay nada que encolar: se cumple de nuevo con `POST /viajes/{id}/cumplir`.
  if (!manifiesto || cumplido?.estado !== 'BORRADOR') return;
  try {
    await r.cumplidosManifiesto.update(cumplido.id, { estado: 'EN_COLA', rndcError: null });
    await r.jobs.encolar({ proceso: 6, documentoTipo: 'cumplido_manifiesto', documentoId: cumplido.id, clave: manifiesto.consecutivo });
  } catch (error) {
    // Que no se pueda encolar no deshace el cumplido de las remesas, que el RNDC ya aceptó.
    if (!(error instanceof DomainError)) throw error;
    await r.cumplidosManifiesto.update(cumplido.id, { estado: 'RECHAZADO', rndcError: error.message });
    await r.viajes.update(viajeId, { estado: 'ERROR_RNDC', estadoAntesError: 'REMESA_CUMPLIDA' });
  }
}

/**
 * Después de radicar o rechazar el cumplido del manifiesto. Radicado, el viaje queda `CUMPLIDO`; rechazado, en error
 * (`REMESA_CUMPLIDA` es el punto de reintento: `POST /viajes/{id}/cumplir` reenvía solo el cumplido del manifiesto).
 */
export async function avanzarPorCumplidoManifiesto(r: Repos, viajeId: string, radicado: boolean): Promise<void> {
  const viaje = await r.viajes.get(viajeId);
  // Un viaje ya en error por el cumplido del manifiesto también se cierra si este se radica por la ruta directa.
  const enErrorDelManifiesto = viaje?.estado === 'ERROR_RNDC' && viaje.estadoAntesError === 'REMESA_CUMPLIDA';
  if (viaje?.estado === 'REMESA_CUMPLIDA') {
    await r.viajes.update(
      viajeId,
      radicado ? { estado: 'CUMPLIDO', estadoAntesError: null } : { estado: 'ERROR_RNDC', estadoAntesError: 'REMESA_CUMPLIDA' },
    );
  } else if (enErrorDelManifiesto && radicado) {
    await r.viajes.update(viajeId, { estado: 'CUMPLIDO', estadoAntesError: null });
  }
}
