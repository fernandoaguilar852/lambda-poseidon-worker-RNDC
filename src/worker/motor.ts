import { randomUUID } from 'node:crypto';
import { DomainError, type MensajeJob, type QueuePort, type Repos } from '@poseidon/core';
import {
  cerrarJob,
  configRndc,
  crearRepos,
  liberarEnvios,
  registrarTransaccion,
  reservarEnvio,
  tomarJob,
  withTenant,
  type Db,
  type JobTomado,
} from '@poseidon/db';
import {
  createRndcClient,
  RndcRechazoError,
  RndcRespuestaInvalidaError,
  RndcTransporteError,
  RndcValidacionError,
  type Ambiente,
  type RndcHosts,
  type RndcTransaccion,
} from '@poseidon/rndc-client';
import { leerCredenciales } from '@poseidon/aws';
import { validarHosts } from './hosts.js';
import type { ContextoProceso, Proceso } from './proceso.js';
import { rechazarAnulacionManifiesto, rechazarAnulacionRemesa, sincronizarAnulacionManifiesto, sincronizarAnulacionRemesa } from './procesos/anulacion.js';
import { rechazarCumplidoManifiesto, sincronizarCumplidoManifiesto } from './procesos/cumplido-manifiesto.js';
import { rechazarCumplidoRemesa, sincronizarCumplidoRemesa } from './procesos/cumplido-remesa.js';
import { rechazarManifiesto, sincronizarManifiesto } from './procesos/manifiesto.js';
import { rechazarRemesa, sincronizarRemesa } from './procesos/remesa.js';
import { sincronizarTercero } from './procesos/tercero.js';
import { sincronizarVehiculo } from './procesos/vehiculo.js';
import { crearFetchRndc } from './transporte.js';
import { referenciaValida, refLocalPermitida, type SecretsPort } from './secretos.js';

/** Procesos que el worker ya sabe enviar. Los demás jobs quedan `EN_COLA` hasta su fase. */
export const PROCESOS: Record<number, Proceso> = {
  3: sincronizarRemesa,
  4: sincronizarManifiesto,
  5: sincronizarCumplidoRemesa,
  6: sincronizarCumplidoManifiesto,
  9: sincronizarAnulacionRemesa,
  32: sincronizarAnulacionManifiesto,
  11: sincronizarTercero,
  12: sincronizarVehiculo,
};

/**
 * Qué hacer con el documento cuando su job termina sin radicarlo (rechazo o intentos agotados). Los
 * maestros no lo necesitan: su estado es la marca de sincronización.
 */
const SIN_RADICAR: Record<number, (r: Repos, documentoId: string, mensaje: string) => Promise<void>> = {
  3: rechazarRemesa,
  4: rechazarManifiesto,
  5: rechazarCumplidoRemesa,
  6: rechazarCumplidoManifiesto,
  9: rechazarAnulacionRemesa,
  32: rechazarAnulacionManifiesto,
};
const SIN_RESPUESTA = 'Sin respuesta del RNDC después de varios intentos';

export interface Configuracion {
  /** Único ambiente RNDC que este despliegue puede usar. */
  ambiente: Ambiente;
  /** Fuera de Lambda nunca se llama a producción. */
  local: boolean;
  /** Acepta `secret_ref = env:RNDC_PRUEBAS`. Solo con `RNDC_PERMITIR_REF_LOCAL=1` y fuera de Lambda. */
  permitirRefLocal?: boolean;
  maxIntentos: number;
  /** Tiempo tras el cual un job `PROCESANDO` se considera abandonado. */
  leaseSegundos: number;
  /** Espera antes del reintento n: `esperaBaseSegundos * 2^(n-1)`, con tope de 15 minutos. */
  esperaBaseSegundos: number;
  hosts?: Partial<RndcHosts>;
  timeoutMs?: number;
}

export interface Dependencias {
  db: () => Promise<Db>;
  secretos: SecretsPort;
  cola: () => QueuePort;
  config: Configuracion;
  /** Transporte SOAP por ambiente. Por defecto: proxy en pruebas y destinos oficiales en producción (`transporte.ts`). */
  fetchRndc?: (ambiente: Ambiente) => typeof fetch;
}

/** Qué hacer con el mensaje de la cola. */
export type Resolucion = { accion: 'borrar' } | { accion: 'reintentar'; esperaSegundos: number };

const BORRAR: Resolucion = { accion: 'borrar' };
const TIMEOUT_RNDC_MS = 30_000;
/** Margen para guardar resultados después de la última llamada. */
const MARGEN_CIERRE_MS = 5_000;

/** El intento perdió el job: se revierte lo que iba a aplicar. */
class IntentoReemplazado extends Error {}

/**
 * Texto que se guarda en el job y que la API muestra al tenant. Solo mensajes del RNDC o de validación:
 * los errores de infraestructura pueden traer nombres de recursos o datos internos.
 */
function mensajeVisible(error: unknown): string {
  const delDominio = [RndcRechazoError, RndcValidacionError, RndcTransporteError, RndcRespuestaInvalidaError, DomainError];
  return delDominio.some((tipo) => error instanceof tipo) ? (error as Error).message : 'Error interno al procesar el envío';
}

export async function procesarJob(
  deps: Dependencias,
  mensaje: MensajeJob,
  tiempoRestanteMs: () => number = () => Number.POSITIVE_INFINITY,
): Promise<Resolucion> {
  // Los jobs que el proceso encola (el manifiesto cuando se radica la última remesa) se publican al final,
  // con lo ya confirmado. Si publicar falla, el republicador los recoge.
  const encolados = new Set<string>();
  try {
    return await ejecutar(deps, mensaje, tiempoRestanteMs, encolados);
  } finally {
    if (encolados.size) {
      await deps
        .cola()
        .publicar([...encolados].map((jobId) => ({ tenantId: mensaje.tenantId, jobId })))
        .catch((error: unknown) => {
          console.error(JSON.stringify({ level: 'error', origen: 'cola', jobs: [...encolados], message: (error as Error).message }));
        });
    }
  }
}

async function ejecutar(
  deps: Dependencias,
  { tenantId, jobId }: MensajeJob,
  tiempoRestanteMs: () => number,
  encolados: Set<string>,
): Promise<Resolucion> {
  const db = await deps.db();
  const { config } = deps;
  const enTenant: ContextoProceso['enTenant'] = async (fn) => {
    const nuevos: string[] = [];
    const resultado = await withTenant(db, tenantId, (trx) =>
      fn(crearRepos(trx, { tenantId, ambiente: config.ambiente, alEncolar: (id) => nuevos.push(id) }), trx),
    );
    // Solo lo confirmado: si la transacción se revierte, no se publica nada.
    for (const id of nuevos) encolados.add(id);
    return resultado;
  };

  const toma = await enTenant((_r, trx) =>
    tomarJob(trx, jobId, {
      procesos: Object.keys(PROCESOS).map(Number),
      leaseSegundos: config.leaseSegundos,
      maxIntentos: config.maxIntentos,
    }),
  );
  // Agotado: se sigue devolviendo para que la cola lo mueva a la DLQ.
  if (toma.tipo === 'agotado') {
    // El documento pudo quedar en cola sin que nadie lo cierre (el job murió sin terminar): se deja rechazado.
    await enTenant(async (r) => void (await SIN_RADICAR[toma.job.proceso]?.(r, toma.job.documentoId, SIN_RESPUESTA)));
    return { accion: 'reintentar', esperaSegundos: 0 };
  }
  if (toma.tipo === 'descartar') return BORRAR;
  const { job } = toma;
  const testigo = randomUUID();

  try {
    const cierre = await PROCESOS[job.proceso]!({
      job,
      enTenant,
      llamar: cliente(deps, job, tenantId, enTenant),
      reservar: (recursoId) =>
        enTenant((_r, trx) =>
          reservarEnvio(trx, { tenantId, recursoId, jobId, testigo, segundos: config.leaseSegundos }),
        ),
      liberar: (recursoId) => enTenant((_r, trx) => liberarEnvios(trx, testigo, recursoId)),
      hayTiempo: () => tiempoRestanteMs() > (config.timeoutMs ?? TIMEOUT_RNDC_MS) + MARGEN_CIERRE_MS,
    });
    const resultado = await enTenant(async (repos, trx) => {
      const r = await cierre(repos);
      const estado = ({ listo: 'OK', pendiente: 'EN_COLA', ocupado: 'ESPERA' } as const)[r];
      if (!(await cerrarJob(trx, job, { estado }))) throw new IntentoReemplazado();
      await liberarEnvios(trx, testigo);
      return r;
    });
    if (resultado !== 'listo') {
      await republicar(deps, { tenantId, jobId }, resultado === 'ocupado' ? config.esperaBaseSegundos : undefined);
    }
    return BORRAR;
  } catch (error) {
    if (error instanceof IntentoReemplazado) return BORRAR;
    const mensaje = mensajeVisible(error);
    if (error instanceof RndcRechazoError || error instanceof RndcValidacionError || error instanceof DomainError) {
      await enTenant(async (r, trx) => {
        if (await cerrarJob(trx, job, { estado: 'RECHAZADO', error: mensaje })) await SIN_RADICAR[job.proceso]?.(r, job.documentoId, mensaje);
      });
      return BORRAR;
    }
    const agotado = job.intentos >= config.maxIntentos;
    const esperaSegundos = Math.min(config.esperaBaseSegundos * 2 ** (job.intentos - 1), 900);
    const { name, message } = error as Error;
    console.error(JSON.stringify({ level: 'error', origen: 'worker', jobId, intento: job.intentos, agotado, name, message }));
    await enTenant(async (r, trx) => {
      const cerrado = await cerrarJob(
        trx,
        job,
        agotado ? { estado: 'DLQ', error: mensaje } : { estado: 'ERROR_REINTENTABLE', error: mensaje, esperaSegundos },
      );
      if (cerrado && agotado) await SIN_RADICAR[job.proceso]?.(r, job.documentoId, SIN_RESPUESTA);
    });
    return { accion: 'reintentar', esperaSegundos: agotado ? 0 : esperaSegundos };
  } finally {
    // Si falla, la reserva vence sola.
    await enTenant((_r, trx) => liberarEnvios(trx, testigo)).catch((error: unknown) => {
      console.error(JSON.stringify({ level: 'error', origen: 'reserva', jobId, message: (error as Error).message }));
    });
  }
}

/** Si publicar falla, el job queda `EN_COLA` y lo recoge el republicador. */
async function republicar(deps: Dependencias, mensaje: MensajeJob, esperaSegundos?: number): Promise<void> {
  try {
    await deps.cola().publicar([mensaje], esperaSegundos);
  } catch (error) {
    console.error(JSON.stringify({ level: 'error', origen: 'cola', jobId: mensaje.jobId, message: (error as Error).message }));
  }
}

/** Prepara el cliente del RNDC del tenant. Los fallos de configuración se reintentan. */
function cliente(
  { secretos, config, fetchRndc }: Dependencias,
  job: JobTomado,
  tenantId: string,
  enTenant: ContextoProceso['enTenant'],
): ContextoProceso['llamar'] {
  let pendiente: Promise<ReturnType<typeof createRndcClient>> | undefined;
  const bitacora: RndcTransaccion[] = [];

  const crear = async () => {
    if (job.ambiente !== config.ambiente) {
      throw new Error(`El job es de ${job.ambiente} y este despliegue es de ${config.ambiente}`);
    }
    if (config.local && job.ambiente === 'produccion') throw new Error('Desde local no se llama al RNDC de producción');
    const tenant = await enTenant((_r, trx) => configRndc(trx, job.ambiente));
    if (!tenant) throw new Error(`El RNDC no está configurado para el ambiente ${job.ambiente}`);
    validarHosts(config.hosts, job.ambiente, config.local);
    // Los secretos de todos los tenants viven en la misma cuenta: la referencia debe ser la de este tenant.
    if (!referenciaValida(tenantId, job.ambiente, tenant.secretRef, refLocalPermitida(config))) {
      throw new Error('La referencia del secreto no corresponde a este tenant y ambiente');
    }
    const credentials = await secretos.credencialesRndc(tenant.secretRef, job.ambiente);
    // El XML va en ISO-8859-1: se valida aquí para que el error no repita caracteres de la clave.
    if ([...credentials.username, ...credentials.password].some((c) => c.codePointAt(0)! > 0xff)) {
      throw new Error('Las credenciales del RNDC tienen caracteres no admitidos');
    }
    return createRndcClient({
      ambiente: job.ambiente,
      credentials,
      ...(config.hosts && { hosts: config.hosts }),
      ...(config.timeoutMs && { timeoutMs: config.timeoutMs }),
      fetch: fetchRndc?.(job.ambiente) ?? crearFetchRndc({ ambiente: job.ambiente, env: process.env, leerSecreto: leerCredenciales }),
      onTransaccion: (t) => bitacora.push(t),
    });
  };

  const guardar = (clave: string) =>
    enTenant(async (repos, trx) => {
      const { id: tenantId } = await repos.tenant();
      for (const t of bitacora.splice(0)) {
        await registrarTransaccion(trx, tenantId, {
          jobId: job.id,
          proceso: t.procesoid,
          tipoSolicitud: t.tipo,
          ambiente: t.ambiente,
          host: t.url,
          clave,
          requestXml: t.requestXml,
          responseXml: t.responseXml ?? null,
          radicado: t.ingresoid ?? null,
          errorCodigo: /RNDC\d+/.exec(t.error ?? '')?.[0] ?? null,
          errorMensaje: t.error ?? null,
          duracionMs: t.duracionMs,
        });
      }
    });

  return async (fn, clave = job.clave) => {
    const rndc = await (pendiente ??= crear());
    try {
      return await fn(rndc);
    } finally {
      // Si la bitácora falla no se cambia el resultado: reintentar reenviaría un documento ya procesado.
      const pendientes = [...bitacora];
      await guardar(clave).catch((error: unknown) => {
        const radicados = pendientes.map((t) => t.ingresoid).filter(Boolean);
        console.error(
          JSON.stringify({ level: 'error', origen: 'bitacora', jobId: job.id, radicados, message: (error as Error).message }),
        );
      });
    }
  };
}
