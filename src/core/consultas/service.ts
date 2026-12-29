import { z } from 'zod';
import { noEncontrado } from '../shared/errors.js';
import { paginationSchema, toPage } from '../shared/pagination.js';
import type { Cond, Repos } from '../shared/ports.js';
import { booleanoQuery, fecha, id as uuid } from '../shared/schemas.js';
import { igualdades, obtener, rangoFechaHora } from '../shared/util.js';
import type { Transaccion } from './model.js';

export const CATEGORIAS_CATALOGO = [
  'naturaleza_carga', 'empaque', 'unidad_medida', 'responsable_pago', 'tipo_cumplido', 'configuracion_vehiculo',
  'carroceria', 'combustible', 'categoria_licencia', 'tipo_operacion', 'tipo_id', 'marca', 'linea', 'color', 'producto',
  'motivo_suspension', 'motivo_anulacion_remesa', 'motivo_anulacion_manifiesto',
] as const;

export const filtrosMunicipioSchema = paginationSchema.extend({
  q: z.string().min(2).optional(),
  departamento: z.string().min(2).optional(),
});
export const filtrosCatalogoSchema = paginationSchema.extend({ q: z.string().min(1).optional() });
export const filtrosTransaccionSchema = paginationSchema.extend({
  jobId: uuid.optional(),
  proceso: z.coerce.number().int().positive().max(32_767).optional(),
  desde: fecha.optional(),
  hasta: fecha.optional(),
  conError: booleanoQuery.optional(),
  radicado: z.coerce.number().int().positive().optional(),
});

export class ConsultaService {
  constructor(private readonly r: Repos) {}

  job(id: string) {
    return obtener(this.r.jobsConsulta, id, 'Job');
  }

  async transacciones(f: z.infer<typeof filtrosTransaccionSchema>) {
    const where: Cond<Transaccion>[] = [
      ...igualdades<Transaccion>({ jobId: f.jobId, proceso: f.proceso, radicado: f.radicado }),
      ...rangoFechaHora<Transaccion>('createdAt', f.desde, f.hasta),
    ];
    if (f.conError !== undefined) {
      const columnas = ['errorCodigo', 'errorMensaje'] as const;
      if (f.conError) where.push({ o: columnas.map((campo) => ({ campo, op: 'notNull' as const })) });
      else where.push(...columnas.map((campo) => ({ campo, op: 'isNull' as const })));
    }
    const { items, total } = await this.r.transacciones.list(where, f, [{ campo: 'createdAt', desc: true }]);
    const vistas = items.map(({ errorCodigo, errorMensaje, ...t }) => ({
      ...t,
      error: errorCodigo || errorMensaje ? { codigo: errorCodigo, mensaje: errorMensaje } : null,
    }));
    return toPage(vistas, total, f);
  }

  async municipios(f: z.infer<typeof filtrosMunicipioSchema>) {
    const { items, total } = await this.r.catalogos.municipios(f, f);
    return toPage(items, total, f);
  }

  async catalogo(categoria: string, f: z.infer<typeof filtrosCatalogoSchema>) {
    if (!(CATEGORIAS_CATALOGO as readonly string[]).includes(categoria)) throw noEncontrado('Catálogo no encontrado');
    const { items, total } = await this.r.catalogos.listar(categoria, f.q, f);
    return toPage(items, total, f);
  }

  /** Nunca devuelve credenciales ni referencias a secretos. */
  async sesion(sub: string | null) {
    const [usuario] = sub ? await this.r.usuarios.find([{ campo: 'cognitoSub', op: 'eq', valor: sub }]) : [];
    if (!usuario || !usuario.activo) throw noEncontrado('Usuario no registrado o inactivo');
    return {
      usuarioId: usuario.id,
      email: usuario.email,
      rol: usuario.rol,
      tenant: await this.r.tenant(),
      ambienteRndc: this.r.ambienteRndc(),
    };
  }
}
