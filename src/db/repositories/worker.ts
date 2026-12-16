import { sql } from 'kysely';
import type { MensajeJob } from '@poseidon/core';
import type { Db, TenantTx } from '../index.js';

/** Operaciones sobre jobs y bitácora que solo usa el worker del RNDC. */
export interface JobTomado {
  id: string;
  proceso: number;
  documentoTipo: string;
  documentoId: string;
  clave: string;
  ambiente: 'pruebas' | 'produccion';
  /** Número de este intento, informativo: se reinicia al reencolar, así que no identifica al intento. */
  intentos: number;
  /** Marca única de este intento (texto, para conservar los microsegundos). Descarta el de un intento reemplazado. */
  tomadoAt: string;
}

/** Documento al que pertenece un job, para dejarlo rechazado cuando el job se agota. */
export interface DocumentoJob {
  proceso: number;
  documentoTipo: string;
  documentoId: string;
}

export type Toma = { tipo: 'tomado'; job: JobTomado } | { tipo: 'descartar' } | { tipo: 'agotado'; job: DocumentoJob };

export async function tomarJob(
  trx: TenantTx,
  jobId: string,
  o: { procesos: number[]; leaseSegundos: number; maxIntentos: number },
): Promise<Toma> {
  const { rows } = await sql<Omit<JobTomado, 'tomadoAt'> & { estado: string; vencido: boolean; antes: boolean }>`
    select id, proceso, documento_tipo as "documentoTipo", documento_id as "documentoId", clave, ambiente, intentos, estado,
           coalesce(tomado_at, updated_at) < now() - make_interval(secs => ${o.leaseSegundos}) as vencido,
           coalesce(proximo_intento_at > now(), false) as antes
    from rndc_job where id = ${jobId} for update`.execute(trx);
  const job = rows[0];
  if (job?.estado === 'DLQ') return { tipo: 'agotado', job };
  const libre =
    job &&
    (job.estado === 'EN_COLA' ||
      // Una copia que llega antes de la espera se descarta: el mensaje original vuelve a su hora.
      (job.estado === 'ERROR_REINTENTABLE' && !job.antes) ||
      (job.estado === 'PROCESANDO' && job.vencido));
  if (!job || !libre || !o.procesos.includes(job.proceso)) return { tipo: 'descartar' };
  // Cubre los intentos que murieron sin cerrar el job (timeout, memoria, caída).
  if (job.intentos >= o.maxIntentos) {
    await sql`update rndc_job set estado = 'DLQ', proximo_intento_at = null,
      ultimo_error = coalesce(ultimo_error, 'El proceso se interrumpió y agotó los intentos') where id = ${jobId}`.execute(trx);
    return { tipo: 'agotado', job };
  }
  // clock_timestamp y no now(): marca la hora de la toma y no la de inicio de la transacción, que incluiría la
  // espera del bloqueo. Se devuelve en texto ISO con zona UTC para conservar los microsegundos sin depender
  // del DateStyle ni de la zona horaria de la sesión.
  const { rows: marca } = await sql<{ tomadoAt: string }>`
    update rndc_job set estado = 'PROCESANDO', intentos = intentos + 1, tomado_at = clock_timestamp(), proximo_intento_at = null
    where id = ${jobId} returning to_char(tomado_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "tomadoAt"`.execute(trx);
  const { estado: _e, vencido: _v, antes: _a, ...datos } = job;
  return { tipo: 'tomado', job: { ...datos, intentos: job.intentos + 1, tomadoAt: marca[0]!.tomadoAt } };
}

/**
 * Devuelve false si otro intento ya tomó el job: en ese caso no se debe aplicar nada.
 * `EN_COLA` significa que quedó trabajo pendiente: reinicia los intentos. `ESPERA` vuelve a la cola sin
 * haber avanzado: no cuenta este intento ni borra los anteriores ni su error.
 */
export async function cerrarJob(
  trx: TenantTx,
  job: JobTomado,
  r: { estado: 'OK' | 'EN_COLA' | 'ESPERA' | 'RECHAZADO' | 'ERROR_REINTENTABLE' | 'DLQ'; error?: string; esperaSegundos?: number },
): Promise<boolean> {
  const espera = r.estado === 'ESPERA';
  const estado = espera ? 'EN_COLA' : r.estado;
  const res = await sql`
    update rndc_job set estado = ${estado}, ultimo_error = ${espera ? sql`ultimo_error` : (r.error ?? null)},
      intentos = ${espera ? sql`intentos - 1` : estado === 'EN_COLA' ? sql`0` : sql`intentos`}, publicado_at = null,
      proximo_intento_at = ${r.esperaSegundos === undefined ? sql`null` : sql`now() + make_interval(secs => ${r.esperaSegundos})`}
    where id = ${job.id} and estado = 'PROCESANDO' and tomado_at = ${job.tomadoAt}::timestamptz
    returning id`.execute(trx);
  return res.rows.length > 0;
}

/**
 * Reserva el envío de un recurso (tercero o vehículo) para este job. Devuelve false si otro job lo está enviando. El mismo
 * job puede retomarla y una reserva vencida es de quien llegue.
 */
export async function reservarEnvio(
  trx: TenantTx,
  r: { tenantId: string; recursoId: string; jobId: string; testigo: string; segundos: number },
): Promise<boolean> {
  const res = await sql`
    insert into rndc_reserva as actual (tenant_id, recurso_id, job_id, testigo, vence_at)
    values (${r.tenantId}, ${r.recursoId}, ${r.jobId}, ${r.testigo}, now() + make_interval(secs => ${r.segundos}))
    on conflict (tenant_id, recurso_id) do update
      set job_id = excluded.job_id, testigo = excluded.testigo, vence_at = excluded.vence_at
      where actual.vence_at < now() or actual.job_id = excluded.job_id
    returning 1`.execute(trx);
  return res.rows.length > 0;
}

/** Libera lo reservado por esta ejecución: un recurso o, sin indicarlo, todos. */
export async function liberarEnvios(trx: TenantTx, testigo: string, recursoId?: string): Promise<void> {
  await sql`delete from rndc_reserva where testigo = ${testigo} ${recursoId ? sql`and recurso_id = ${recursoId}` : sql``}`.execute(trx);
}

export interface NuevaTransaccion {
  jobId: string;
  proceso: number;
  tipoSolicitud: number;
  ambiente: string;
  host: string;
  clave: string;
  requestXml: string;
  responseXml: string | null;
  radicado: string | null;
  errorCodigo: string | null;
  errorMensaje: string | null;
  duracionMs: number;
}

export async function registrarTransaccion(trx: TenantTx, tenantId: string, t: NuevaTransaccion): Promise<void> {
  await sql`
    insert into rndc_transaccion (tenant_id, job_id, proceso, tipo_solicitud, ambiente, host, clave, request_xml,
      response_xml, radicado, error_codigo, error_mensaje, duracion_ms)
    values (${tenantId}, ${t.jobId}, ${t.proceso}, ${t.tipoSolicitud}, ${t.ambiente}, ${t.host}, ${t.clave}, ${t.requestXml},
      ${t.responseXml}, ${t.radicado}, ${t.errorCodigo}, ${t.errorMensaje}, ${t.duracionMs})`.execute(trx);
}

export async function configRndc(trx: TenantTx, ambiente: string): Promise<{ secretRef: string } | null> {
  const { rows } = await sql<{ secretRef: string }>`
    select secret_ref as "secretRef" from tenant_rndc_config where ambiente = ${ambiente} and activo`.execute(trx);
  return rows[0] ?? null;
}

/**
 * Jobs que se quedaron sin mensaje en la cola. Debe usarse con la conexión del rol
 * `poseidon_scheduler`, el único que ve jobs de todos los tenants (y solo sus ids y estado).
 */
export async function jobsPendientes(
  db: Db,
  o: { procesos: number[]; margenSegundos: number; leaseSegundos: number; limite: number },
): Promise<MensajeJob[]> {
  if (!o.procesos.length) return [];
  const hace = (s: number) => sql`now() - make_interval(secs => ${s})`;
  const { rows } = await sql<MensajeJob>`
    select tenant_id as "tenantId", id as "jobId" from rndc_job
    where proceso = any(${o.procesos})
      and (publicado_at is null or publicado_at < ${hace(o.margenSegundos)})
      and (
        (estado = 'EN_COLA' and updated_at < ${hace(o.margenSegundos)}) or
        (estado = 'ERROR_REINTENTABLE' and coalesce(proximo_intento_at, updated_at) < ${hace(o.margenSegundos)}) or
        (estado = 'PROCESANDO' and coalesce(tomado_at, updated_at) < ${hace(o.leaseSegundos)}))
    order by coalesce(publicado_at, updated_at) limit ${o.limite}`.execute(db);
  return rows;
}

/** Anota la republicación para no repetirla en cada ciclo mientras el mensaje espera su turno. */
export async function marcarPublicados(trx: TenantTx, jobIds: string[]): Promise<void> {
  await sql`update rndc_job set publicado_at = now() where id = any(${jobIds})`.execute(trx);
}
