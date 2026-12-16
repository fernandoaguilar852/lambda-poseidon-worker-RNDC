import { sql } from 'kysely';
import type { EditarParametro, FiltrosParametro, NuevoParametro, Parametro, ParametroRepository } from '@poseidon/core';
import type { TenantTx } from '../index.js';

// Las fechas se leen como texto: el driver convertiría `date` a Date en la zona del servidor.
const columnas = [
  'id',
  'clave',
  'valor',
  sql<string>`vigente_desde::text`.as('vigente_desde'),
  sql<string | null>`vigente_hasta::text`.as('vigente_hasta'),
  'created_at',
] as const;

interface Fila {
  id: string;
  clave: string;
  valor: unknown;
  vigente_desde: string;
  vigente_hasta: string | null;
  created_at: Date;
}

const toModel = (f: Fila): Parametro => ({
  id: f.id,
  clave: f.clave,
  valor: f.valor,
  vigenteDesde: f.vigente_desde,
  vigenteHasta: f.vigente_hasta,
  createdAt: f.created_at.toISOString(),
});

export class KyselyParametroRepository implements ParametroRepository {
  /** El tenant activo ya está fijado en la transacción (RLS); tenantId solo se usa al insertar. */
  constructor(
    private readonly trx: TenantTx,
    private readonly tenantId: string,
  ) {}

  async list(f: FiltrosParametro): Promise<{ items: Parametro[]; total: number }> {
    let base = this.trx.selectFrom('parametro');
    if (f.clave) base = base.where('clave', '=', f.clave);
    if (f.vigenteEn) {
      const en = f.vigenteEn;
      base = base
        .where('vigente_desde', '<=', en)
        .where((eb) => eb.or([eb('vigente_hasta', 'is', null), eb('vigente_hasta', '>=', en)]));
    }
    const { total } = await base.select((eb) => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
    const filas = await base
      .select(columnas)
      .orderBy('clave')
      .orderBy('vigente_desde', 'desc')
      .limit(f.pageSize)
      .offset((f.pageNumber - 1) * f.pageSize)
      .execute();
    return { items: filas.map(toModel), total: Number(total) };
  }

  async findById(id: string): Promise<Parametro | null> {
    const fila = await this.trx.selectFrom('parametro').select(columnas).where('id', '=', id).executeTakeFirst();
    return fila ? toModel(fila) : null;
  }

  async create(d: NuevoParametro): Promise<Parametro | null> {
    const fila = await this.trx
      .insertInto('parametro')
      .values({
        tenant_id: this.tenantId,
        clave: d.clave,
        valor: JSON.stringify(d.valor),
        vigente_desde: d.vigenteDesde,
        vigente_hasta: d.vigenteHasta,
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'clave', 'vigente_desde']).doNothing())
      .returning(columnas)
      .executeTakeFirst();
    return fila ? toModel(fila) : null;
  }

  async update(id: string, cambios: EditarParametro): Promise<Parametro | null> {
    const fila = await this.trx
      .updateTable('parametro')
      .set({
        ...(cambios.valor !== undefined && { valor: JSON.stringify(cambios.valor) }),
        ...(cambios.vigenteHasta !== undefined && { vigente_hasta: cambios.vigenteHasta }),
      })
      .where('id', '=', id)
      .returning(columnas)
      .executeTakeFirst();
    return fila ? toModel(fila) : null;
  }
}
