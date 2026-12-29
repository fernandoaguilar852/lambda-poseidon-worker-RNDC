import type { Repos } from '@poseidon/core';
import type { JobTomado, TenantTx } from '@poseidon/db';
import type { RndcClient } from '@poseidon/rndc-client';

export interface ContextoProceso {
  job: JobTomado;
  /** Transacción corta con el tenant del job. Nunca llamar al RNDC dentro. */
  enTenant<T>(fn: (repos: Repos, trx: TenantTx) => Promise<T>): Promise<T>;
  /**
   * Llama al RNDC y deja cada intercambio en la bitácora, haya salido bien o mal. `clave` identifica lo
   * enviado cuando no es el documento del job.
   */
  llamar<T>(fn: (rndc: RndcClient) => Promise<T>, clave?: string): Promise<T>;
  /** Reserva el envío de un tercero o vehículo. False si otro job lo está enviando. Se libera al terminar el job. */
  reservar(recursoId: string): Promise<boolean>;
  liberar(recursoId: string): Promise<void>;
  /** ¿Alcanza el tiempo de la función para otra llamada? */
  hayTiempo(): boolean;
}

/**
 * `pendiente`: quedó trabajo y el job vuelve a la cola. `ocupado`: otro job está enviando un maestro
 * necesario y vuelve a la cola con espera.
 */
export type Resultado = 'listo' | 'pendiente' | 'ocupado';

/** Último paso, ejecutado en la misma transacción que cierra el job. */
export type Cierre = (repos: Repos) => Promise<Resultado>;

/**
 * Envía el documento del job. Un `DomainError`, `RndcValidacionError` o `RndcRechazoError` lo deja
 * RECHAZADO; cualquier otro error se reintenta.
 */
export type Proceso = (ctx: ContextoProceso) => Promise<Cierre>;
