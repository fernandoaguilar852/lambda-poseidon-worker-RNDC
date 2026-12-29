import type { TenantTx } from '../index.js';

export interface RespuestaGuardada {
  status: number;
  body: unknown;
}

export type Reserva =
  | { estado: 'nueva' }
  | { estado: 'repetida'; respuesta: RespuestaGuardada }
  | { estado: 'conflicto' };

/**
 * Reserva la clave dentro de la misma transacción de la operación: si esta falla, la reserva se
 * deshace; una petición concurrente con la misma clave espera a que la primera termine.
 */
export async function reservarIdempotencia(
  trx: TenantTx,
  d: { tenantId: string; clave: string; metodoRuta: string; requestHash: string },
): Promise<Reserva> {
  const insertada = await trx
    .insertInto('idempotencia')
    .values({ tenant_id: d.tenantId, clave: d.clave, metodo_ruta: d.metodoRuta, request_hash: d.requestHash })
    .onConflict((oc) => oc.columns(['tenant_id', 'clave']).doNothing())
    .returning('clave')
    .executeTakeFirst();
  if (insertada) return { estado: 'nueva' };

  const previa = await trx
    .selectFrom('idempotencia')
    .select(['metodo_ruta', 'request_hash', 'respuesta_status', 'respuesta_body'])
    .where('clave', '=', d.clave)
    .executeTakeFirstOrThrow();
  if (previa.metodo_ruta !== d.metodoRuta || previa.request_hash !== d.requestHash || previa.respuesta_status === null) {
    return { estado: 'conflicto' };
  }
  return { estado: 'repetida', respuesta: { status: previa.respuesta_status, body: previa.respuesta_body } };
}

export async function guardarRespuestaIdempotente(
  trx: TenantTx,
  clave: string,
  respuesta: RespuestaGuardada,
): Promise<void> {
  await trx
    .updateTable('idempotencia')
    .set({ respuesta_status: respuesta.status, respuesta_body: JSON.stringify(respuesta.body ?? null) })
    .where('clave', '=', clave)
    .execute();
}
