import type { Page, PageRequest } from './pagination.js';
import type { ParametroRepository } from '../parametros/repository.js';
import type { Tercero } from '../terceros/model.js';
import type { Sede } from '../sedes/model.js';
import type { Vehiculo } from '../vehiculos/model.js';
import type { Conductor } from '../conductores/model.js';
import type { Cliente } from '../clientes/model.js';
import type { Tarifa } from '../tarifas/model.js';
import type { CumplidoRemesa, Remesa } from '../remesas/model.js';
import type { CumplidoManifiesto, Manifiesto, ManifiestoRemesa } from '../manifiestos/model.js';
import type { Viaje } from '../viajes/model.js';
import type { Job, Municipio, EntradaCatalogo, Tenant, Transaccion, Usuario } from '../consultas/model.js';

export type Cond<T> =
  | { campo: keyof T & string; op: 'eq' | 'ne' | 'ilike' | 'gte' | 'lte' | 'in'; valor: unknown }
  | { campo: keyof T & string; op: 'isNull' | 'notNull' }
  | { o: Cond<T>[] };

export interface Orden<T> {
  campo: keyof T & string;
  desc?: boolean;
}

/** Acceso a una tabla del tenant activo. Implementado en @poseidon/db. */
export interface Store<T extends { id: string }> {
  /** `bloquear` toma la fila (FOR UPDATE) hasta el fin de la transacción. */
  get(id: string, opts?: { bloquear?: boolean }): Promise<T | null>;
  find(where: Cond<T>[], orden?: Orden<T>[]): Promise<T[]>;
  list(where: Cond<T>[], page: PageRequest, orden?: Orden<T>[]): Promise<{ items: T[]; total: number }>;
  insert(data: Partial<T>): Promise<T>;
  update(id: string, cambios: Partial<T>): Promise<T | null>;
  /** Solo para tablas de relación; maestros y documentos no se borran. */
  delete(id: string): Promise<void>;
}

export interface Catalogos {
  /** alias legible → código RNDC (D10) */
  codigo(categoria: string, alias: string): Promise<string | null>;
  alias(categoria: string, codigo: string): Promise<string | null>;
  listar(categoria: string, q: string | undefined, page: PageRequest): Promise<{ items: EntradaCatalogo[]; total: number }>;
  municipios(
    f: { q?: string; departamento?: string },
    page: PageRequest,
  ): Promise<{ items: Municipio[]; total: number }>;
  existeMunicipio(codigo: string): Promise<boolean>;
}

export interface MensajeJob {
  tenantId: string;
  jobId: string;
}

export interface NuevoJob {
  proceso: number;
  documentoTipo: Job['documentoTipo'];
  documentoId: string;
  clave: string;
}

export interface Jobs {
  /** Crea o reactiva el job y lo deja pendiente de publicar al confirmar la transacción. */
  encolar(job: NuevoJob): Promise<{ jobId: string; estado: Job['estado'] }>;
}

/** La cola aceptó unos mensajes y rechazó estos. */
export class PublicacionParcial extends Error {
  override name = 'PublicacionParcial';
  constructor(readonly rechazados: string[]) {
    super(`La cola rechazó ${rechazados.length} mensaje(s)`);
  }
}

/** Cola de radicaciones (SQS en la nube). */
export interface QueuePort {
  /** `esperaSegundos` retrasa la entrega (SQS admite hasta 900). */
  publicar(mensajes: MensajeJob[], esperaSegundos?: number): Promise<void>;
}

export interface Repos {
  terceros: Store<Tercero>;
  sedes: Store<Sede>;
  vehiculos: Store<Vehiculo>;
  conductores: Store<Conductor>;
  clientes: Store<Cliente>;
  tarifas: Store<Tarifa>;
  viajes: Store<Viaje>;
  remesas: Store<Remesa>;
  manifiestos: Store<Manifiesto>;
  manifiestoRemesas: Store<ManifiestoRemesa>;
  cumplidosRemesa: Store<CumplidoRemesa>;
  cumplidosManifiesto: Store<CumplidoManifiesto>;
  jobsConsulta: Store<Job>;
  transacciones: Store<Transaccion>;
  usuarios: Store<Usuario>;
  parametros: ParametroRepository;
  catalogos: Catalogos;
  jobs: Jobs;
  tenant(): Promise<Tenant>;
  /** Ejecuta `fn` en un punto de guardado: si lanza, se deshace solo lo que ella escribió. */
  puntoDeGuardado<T>(fn: () => Promise<T>): Promise<T>;
  ambienteRndc(): string;
  siguienteConsecutivo(tipo: 'remesa' | 'manifiesto'): Promise<string>;
}

export type { Page, PageRequest };
