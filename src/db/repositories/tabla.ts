import { sql, type RawBuilder } from 'kysely';
import type { Cond, Orden, PageRequest, Store } from '@poseidon/core';
import type { TenantTx } from '../index.js';

/** Tipo de la columna: define cómo se lee y se escribe. */
export type Tipo = 'text' | 'num' | 'bool' | 'date' | 'ts' | 'json';
export type Columnas = Record<string, readonly [columna: string, tipo: Tipo]>;

const escapar = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);

function leer(valor: unknown, tipo: Tipo): unknown {
  if (valor === null || valor === undefined) return null;
  if (tipo === 'num') return Number(valor); // numeric y bigint llegan como texto
  if (tipo === 'ts') return (valor as Date).toISOString();
  return valor;
}

/**
 * Store genérico sobre una tabla del tenant activo (RLS). Los nombres de tabla y columna salen solo
 * del mapa declarado en código; todo valor va como parámetro de la consulta.
 */
export class TablaStore<T extends { id: string }> implements Store<T> {
  constructor(
    private readonly trx: TenantTx,
    private readonly tabla: string,
    private readonly columnas: Columnas,
    /** null en catálogos o vistas sin columna tenant_id propia. */
    private readonly tenantId: string,
  ) {}

  private columna(campo: string): readonly [string, Tipo] {
    const c = Object.hasOwn(this.columnas, campo) ? this.columnas[campo] : undefined;
    if (!c) throw new Error(`Campo desconocido en ${this.tabla}: ${campo}`);
    return c;
  }

  private seleccion(): RawBuilder<unknown> {
    return sql.join(
      Object.entries(this.columnas).map(([campo, [col, tipo]]) =>
        // `date` como texto: el driver la convertiría a Date en la zona del servidor.
        tipo === 'date' ? sql`${sql.ref(col)}::text as ${sql.id(campo)}` : sql`${sql.ref(col)} as ${sql.id(campo)}`,
      ),
    );
  }

  private modelo(fila: Record<string, unknown>): T {
    return Object.fromEntries(Object.entries(this.columnas).map(([campo, [, tipo]]) => [campo, leer(fila[campo], tipo)])) as T;
  }

  private condicion(c: Cond<T>): RawBuilder<unknown> {
    if ('o' in c) return sql`(${sql.join(c.o.map((x) => this.condicion(x)), sql` or `)})`;
    const [col] = this.columna(c.campo);
    const ref = sql.ref(col);
    switch (c.op) {
      case 'isNull':
        return sql`${ref} is null`;
      case 'notNull':
        return sql`${ref} is not null`;
      case 'in':
        // Un solo parámetro de tipo arreglo: sin el tope de 65.535 parámetros por consulta.
        return sql`${ref} = any(${c.valor})`;
      case 'ilike':
        return sql`${ref} ilike ${`%${escapar(String(c.valor))}%`}`;
      default: {
        const op = { eq: '=', ne: '<>', gte: '>=', lte: '<=' }[c.op];
        return sql`${ref} ${sql.raw(op)} ${c.valor}`;
      }
    }
  }

  private where(conds: Cond<T>[]): RawBuilder<unknown> {
    return conds.length ? sql`where ${sql.join(conds.map((c) => this.condicion(c)), sql` and `)}` : sql``;
  }

  private orden(orden: Orden<T>[] = []): RawBuilder<unknown> {
    // La clave primaria al final hace estable la paginación.
    const partes = [...orden, { campo: 'id' as keyof T & string }].map(
      (o) => sql`${sql.ref(this.columna(o.campo)[0])} ${sql.raw(o.desc ? 'desc' : 'asc')}`,
    );
    return sql`order by ${sql.join(partes)}`;
  }

  private async consultar(consulta: RawBuilder<unknown>): Promise<Record<string, unknown>[]> {
    return (await consulta.execute(this.trx)).rows as Record<string, unknown>[];
  }

  async get(id: string, opts: { bloquear?: boolean } = {}): Promise<T | null> {
    const [fila] = await this.consultar(
      sql`select ${this.seleccion()} from ${sql.table(this.tabla)} ${this.where([{ campo: 'id', op: 'eq', valor: id }])} ${opts.bloquear ? sql`for update` : sql``}`,
    );
    return fila ? this.modelo(fila) : null;
  }

  async find(where: Cond<T>[], orden?: Orden<T>[]): Promise<T[]> {
    const filas = await this.consultar(
      sql`select ${this.seleccion()} from ${sql.table(this.tabla)} ${this.where(where)} ${this.orden(orden)}`,
    );
    return filas.map((f) => this.modelo(f));
  }

  async list(where: Cond<T>[], page: PageRequest, orden?: Orden<T>[]): Promise<{ items: T[]; total: number }> {
    const [conteo] = await this.consultar(
      sql`select count(*) as total from ${sql.table(this.tabla)} ${this.where(where)}`,
    );
    const filas = await this.consultar(
      sql`select ${this.seleccion()} from ${sql.table(this.tabla)} ${this.where(where)} ${this.orden(orden)}
          limit ${page.pageSize} offset ${(page.pageNumber - 1) * page.pageSize}`,
    );
    return { items: filas.map((f) => this.modelo(f)), total: Number(conteo!.total) };
  }

  private escribir(data: Partial<T>): [columna: string, valor: unknown][] {
    return Object.entries(data)
      .filter(([, v]) => v !== undefined)
      .map(([campo, v]) => {
        const [col, tipo] = this.columna(campo);
        return [col, tipo === 'json' && v !== null ? JSON.stringify(v) : v];
      });
  }

  async insert(data: Partial<T>): Promise<T> {
    const pares: [string, unknown][] = [['tenant_id', this.tenantId], ...this.escribir(data)];
    const [fila] = await this.consultar(
      sql`insert into ${sql.table(this.tabla)} (${sql.join(pares.map(([c]) => sql.ref(c)))})
          values (${sql.join(pares.map(([, v]) => sql`${v}`))}) returning ${this.seleccion()}`,
    );
    return this.modelo(fila!);
  }

  async update(id: string, cambios: Partial<T>): Promise<T | null> {
    const pares = this.escribir(cambios);
    if (!pares.length) return this.get(id);
    const [fila] = await this.consultar(
      sql`update ${sql.table(this.tabla)} set ${sql.join(pares.map(([c, v]) => sql`${sql.ref(c)} = ${v}`))}
          ${this.where([{ campo: 'id', op: 'eq', valor: id }])} returning ${this.seleccion()}`,
    );
    return fila ? this.modelo(fila) : null;
  }

  async delete(id: string): Promise<void> {
    await this.consultar(sql`delete from ${sql.table(this.tabla)} ${this.where([{ campo: 'id', op: 'eq', valor: id }])}`);
  }
}
