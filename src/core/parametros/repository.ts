import type { Parametro } from './model.js';
import type { EditarParametro, FiltrosParametro } from './schemas.js';

export interface NuevoParametro {
  clave: string;
  valor: unknown;
  vigenteDesde: string;
  vigenteHasta: string | null;
}

/** Implementado en @poseidon/db. Todas las operaciones quedan limitadas al tenant activo. */
export interface ParametroRepository {
  list(filtros: FiltrosParametro): Promise<{ items: Parametro[]; total: number }>;
  findById(id: string): Promise<Parametro | null>;
  /** Devuelve null si ya existe la misma (clave, vigenteDesde). */
  create(data: NuevoParametro): Promise<Parametro | null>;
  update(id: string, cambios: EditarParametro): Promise<Parametro | null>;
}
