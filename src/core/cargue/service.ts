import { z } from 'zod';
import { ClienteService } from '../clientes/service.js';
import { ConductorService, crearConductorSchema } from '../conductores/service.js';
import { crearSedeSchema, SedeService } from '../sedes/service.js';
import { DomainError, invalido } from '../shared/errors.js';
import type { Repos } from '../shared/ports.js';
import { texto, tipoId } from '../shared/schemas.js';
import { crearTerceroSchema, TerceroService } from '../terceros/service.js';
import { crearVehiculoSchema, VehiculoService } from '../vehiculos/service.js';

/** Límite técnico: un envío es una sola transacción y una sola petición HTTP. */
export const MAX_FILAS_CARGUE = 200;

export const cargueSchema = z.strictObject({
  validarSolamente: z.boolean(),
  filas: z.array(z.record(z.string(), z.unknown())).min(1).max(MAX_FILAS_CARGUE),
});
type Cargue = z.infer<typeof cargueSchema>;

const enEspanol = z.locales.es().localeError;
const sede = crearSedeSchema.omit({ terceroId: true, latitud: true, longitud: true });
const filaCliente = crearTerceroSchema.extend({ sede: sede.optional() });
const persona = z.strictObject({ tipoId, numId: texto });
const filaVehiculo = crearVehiculoSchema
  .omit({ propietarioId: true, tenedorId: true })
  .extend({ propietario: persona.optional(), tenedor: persona.optional() });
const filaConductor = crearTerceroSchema.extend(crearConductorSchema.omit({ terceroId: true }).shape);

export interface ResultadoCargue {
  creados: number;
  omitidos: { fila: number; motivo: string }[];
  errores: { fila: number; campo: string; mensaje: string }[];
}

/** Deshace el cargue completo sin que sea un error para quien llama. */
class Deshacer extends Error {}

export class CargueService {
  constructor(private readonly r: Repos) {}

  clientes(d: Cargue) {
    return this.procesar(d, filaCliente, async ({ sede: datosSede, ...tercero }) => {
      const { id: terceroId, existia } = await this.tercero(tercero);
      if (existia && (await this.r.clientes.find([{ campo: 'terceroId', op: 'eq', valor: terceroId }])).length) {
        return datosSede ? 'El cliente ya existe; la sede no se agregó' : 'El cliente ya existe';
      }
      await new ClienteService(this.r).crear({ terceroId });
      if (datosSede) {
        const previas = await this.r.sedes.find([
          { campo: 'terceroId', op: 'eq', valor: terceroId },
          { campo: 'codSede', op: 'eq', valor: datosSede.codSede },
        ]);
        if (!previas.length) await new SedeService(this.r).crear({ ...datosSede, terceroId });
      }
      return null;
    });
  }

  vehiculos(d: Cargue) {
    return this.procesar(d, filaVehiculo, async ({ propietario, tenedor, ...vehiculo }) => {
      if ((await this.r.vehiculos.find([{ campo: 'placa', op: 'eq', valor: vehiculo.placa }])).length) {
        return 'La placa ya existe';
      }
      await new VehiculoService(this.r).crear({
        ...vehiculo,
        ...(propietario && { propietarioId: await this.existente(propietario, 'propietario') }),
        ...(tenedor && { tenedorId: await this.existente(tenedor, 'tenedor') }),
      });
      return null;
    });
  }

  conductores(d: Cargue) {
    return this.procesar(d, filaConductor, async ({ numLicencia, categoriaLicencia, licenciaVence, ...tercero }) => {
      const { id: terceroId, existia } = await this.tercero(tercero);
      if (existia && (await this.r.conductores.find([{ campo: 'terceroId', op: 'eq', valor: terceroId }])).length) {
        return 'El conductor ya existe';
      }
      await new ConductorService(this.r).crear({ terceroId, numLicencia, categoriaLicencia, licenciaVence });
      return null;
    });
  }

  private buscar({ tipoId, numId }: { tipoId: string; numId: string }) {
    return this.r.terceros.find([
      { campo: 'tipoId', op: 'eq', valor: tipoId },
      { campo: 'numId', op: 'eq', valor: numId },
    ]);
  }

  /** Reutiliza el tercero si ya existe, sin modificarlo. */
  private async tercero(d: z.infer<typeof crearTerceroSchema>) {
    const [previo] = await this.buscar(d);
    if (previo) return { id: previo.id, existia: true };
    return { id: (await new TerceroService(this.r).crear(d)).id, existia: false };
  }

  private async existente(p: { tipoId: string; numId: string }, campo: string) {
    const [tercero] = await this.buscar(p);
    if (!tercero) throw invalido(`El ${campo} ${p.tipoId} ${p.numId} no existe como tercero`);
    return tercero.id;
  }

  /**
   * Todo o nada: se procesan todas las filas para reportar todos los errores; si hay alguno, o si solo
   * se está validando, se deshace. `guardar` devuelve el motivo cuando la fila se omite.
   */
  private async procesar<S extends z.ZodType>(
    { filas, validarSolamente }: Cargue,
    esquema: S,
    guardar: (fila: z.output<S>) => Promise<string | null>,
  ): Promise<ResultadoCargue> {
    const resultado: ResultadoCargue = { creados: 0, omitidos: [], errores: [] };
    try {
      await this.r.puntoDeGuardado(async () => {
        for (const [i, cruda] of filas.entries()) {
          const fila = i + 1;
          const datos = esquema.safeParse(cruda, { error: enEspanol });
          if (!datos.success) {
            resultado.errores.push(...datos.error.issues.map((e) => ({ fila, campo: e.path.join('.'), mensaje: e.message })));
            continue;
          }
          try {
            const motivo = await this.r.puntoDeGuardado(() => guardar(datos.data));
            if (motivo) resultado.omitidos.push({ fila, motivo });
            else resultado.creados++;
          } catch (error) {
            resultado.errores.push({ fila, campo: '', mensaje: mensajeDeFila(error) });
          }
        }
        if (validarSolamente || resultado.errores.length) throw new Deshacer();
      });
    } catch (error) {
      if (!(error instanceof Deshacer)) throw error;
    }
    if (resultado.errores.length) resultado.creados = 0;
    return resultado;
  }
}

/** Errores de la fila; cualquier otro fallo (conexión, programación) se propaga. */
function mensajeDeFila(error: unknown): string {
  if (error instanceof DomainError) return error.message;
  const codigo = (error as { code?: unknown } | null)?.code;
  // Clases 22 y 23 de PostgreSQL (dato inválido o restricción). No se devuelve el detalle de la BD.
  if (typeof codigo === 'string' && /^2[23]/.test(codigo)) return 'Un valor no es válido o el registro ya existe';
  throw error;
}
