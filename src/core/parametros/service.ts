import { DomainError } from '../shared/errors.js';
import { toPage, type Page } from '../shared/pagination.js';
import type { Parametro } from './model.js';
import type { ParametroRepository } from './repository.js';
import type { CrearParametro, EditarParametro, FiltrosParametro } from './schemas.js';

/** Fecha calendario en Colombia (YYYY-MM-DD), independiente de la zona del servidor. */
export function hoyColombia(ahora: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(ahora);
}

export class ParametroService {
  constructor(
    private readonly repo: ParametroRepository,
    private readonly hoy: () => string = hoyColombia,
  ) {}

  async listar(filtros: FiltrosParametro): Promise<Page<Parametro>> {
    const { items, total } = await this.repo.list(filtros);
    return toPage(items, total, filtros);
  }

  async obtener(id: string): Promise<Parametro> {
    const parametro = await this.repo.findById(id);
    if (!parametro) throw new DomainError('no_encontrado', 'Parámetro no encontrado');
    return parametro;
  }

  async crear(data: CrearParametro): Promise<Parametro> {
    const vigenteDesde = data.vigenteDesde ?? this.hoy();
    const vigenteHasta = data.vigenteHasta ?? null;
    this.validarVigencia(vigenteDesde, vigenteHasta);
    const creado = await this.repo.create({ clave: data.clave, valor: data.valor, vigenteDesde, vigenteHasta });
    if (!creado) throw new DomainError('conflicto', 'Ya existe esa clave con la misma fecha de inicio de vigencia');
    return creado;
  }

  async editar(id: string, cambios: EditarParametro): Promise<Parametro> {
    const actual = await this.obtener(id);
    if (cambios.vigenteHasta !== undefined) this.validarVigencia(actual.vigenteDesde, cambios.vigenteHasta);
    const editado = await this.repo.update(id, cambios);
    if (!editado) throw new DomainError('no_encontrado', 'Parámetro no encontrado');
    return editado;
  }

  /** No hay borrado físico: cierra la vigencia hoy. */
  async cerrar(id: string): Promise<Parametro> {
    const actual = await this.obtener(id);
    const hoy = this.hoy();
    if (actual.vigenteDesde > hoy) {
      throw new DomainError('conflicto', 'La vigencia aún no inicia; no se puede cerrar con fecha de hoy');
    }
    if (actual.vigenteHasta !== null && actual.vigenteHasta <= hoy) return actual; // ya cerrada: no extenderla
    return this.editar(id, { vigenteHasta: hoy });
  }

  private validarVigencia(desde: string, hasta: string | null): void {
    if (hasta !== null && hasta < desde) {
      throw new DomainError('validacion', 'vigenteHasta no puede ser anterior a vigenteDesde');
    }
  }
}
