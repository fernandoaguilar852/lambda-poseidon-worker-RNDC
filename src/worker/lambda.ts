import { jobsPendientes, marcarPublicados, withTenant, type Db } from '@poseidon/db';
import { PublicacionParcial, type QueuePort } from '@poseidon/core';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { procesarJob, PROCESOS, type Dependencias } from './motor.js';

/** Cambia cuánto tarda en volver un mensaje devuelto a la cola. */
export type Aplazar = (receiptHandle: string, segundos: number) => Promise<void>;

export async function consumir(
  deps: Dependencias,
  event: SQSEvent,
  aplazar: Aplazar,
  tiempoRestanteMs: () => number,
): Promise<SQSBatchResponse> {
  const fallidos: SQSBatchResponse['batchItemFailures'] = [];
  for (const record of event.Records) {
    try {
      const { tenantId, jobId } = JSON.parse(record.body) as { tenantId: string; jobId: string };
      const r = await procesarJob(deps, { tenantId, jobId }, tiempoRestanteMs);
      if (r.accion === 'borrar') continue;
      fallidos.push({ itemIdentifier: record.messageId });
      // 0 también se envía: un job agotado debe llegar cuanto antes a la DLQ.
      await aplazar(record.receiptHandle, r.esperaSegundos);
    } catch (error) {
      console.error(JSON.stringify({ level: 'error', origen: 'worker', messageId: record.messageId, message: (error as Error).message }));
      if (!fallidos.some((f) => f.itemIdentifier === record.messageId)) fallidos.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures: fallidos };
}

export interface OpcionesRepublicar {
  programador: () => Promise<Db>;
  db: () => Promise<Db>;
  cola: () => QueuePort;
  margenSegundos: number;
  leaseSegundos: number;
}

/** Vuelve a publicar los jobs que quedaron sin mensaje (fallo al publicar o worker interrumpido). */
export async function republicarPendientes(o: OpcionesRepublicar): Promise<number> {
  const mensajes = await jobsPendientes(await o.programador(), {
    procesos: Object.keys(PROCESOS).map(Number),
    margenSegundos: o.margenSegundos,
    leaseSegundos: o.leaseSegundos,
    limite: 500,
  });
  if (!mensajes.length) return 0;
  let rechazados = new Set<string>();
  let fallo: PublicacionParcial | undefined;
  try {
    await o.cola().publicar(mensajes);
  } catch (error) {
    if (!(error instanceof PublicacionParcial)) throw error;
    fallo = error;
    rechazados = new Set(error.rechazados);
  }
  // Lo entregado se anota aunque otros fallen, para no reenviarlo en el siguiente ciclo.
  const entregados = mensajes.filter((m) => !rechazados.has(m.jobId));
  const db = await o.db();
  for (const [tenantId, suyos] of porTenant(entregados)) {
    await withTenant(db, tenantId, (trx) => marcarPublicados(trx, suyos));
  }
  if (fallo) throw fallo;
  return entregados.length;
}

function porTenant(mensajes: { tenantId: string; jobId: string }[]): Map<string, string[]> {
  const grupos = new Map<string, string[]>();
  for (const m of mensajes) grupos.set(m.tenantId, [...(grupos.get(m.tenantId) ?? []), m.jobId]);
  return grupos;
}
