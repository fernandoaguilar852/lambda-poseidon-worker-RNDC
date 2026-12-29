import { sql } from 'kysely';
import {
  regla,
  conflicto,
  type Catalogos,
  type EntradaCatalogo,
  type Jobs,
  type Municipio,
  type Repos,
  type Store,
  type Tenant,
} from '@poseidon/core';
import { nextConsecutivo, type TenantTx } from '../index.js';
import { TABLAS } from './columnas.js';
import { KyselyParametroRepository } from './parametros.js';
import { TablaStore } from './tabla.js';

const patron = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

function catalogos(trx: TenantTx): Catalogos {
  const uno = async (query: ReturnType<typeof sql<{ v: string }>>) => (await query.execute(trx)).rows[0]?.v ?? null;
  async function pagina<T>(campos: ReturnType<typeof sql>, desde: ReturnType<typeof sql>, orden: string, p: { pageSize: number; pageNumber: number }) {
    const total = (await sql<{ total: string }>`select count(*) as total ${desde}`.execute(trx)).rows[0]!.total;
    const filas = await sql<T>`select ${campos} ${desde} order by ${sql.ref(orden)} limit ${p.pageSize} offset ${(p.pageNumber - 1) * p.pageSize}`.execute(trx);
    return { items: filas.rows, total: Number(total) };
  }
  return {
    codigo: (categoria, alias) =>
      uno(sql`select codigo as v from catalogo_rndc where categoria = ${categoria} and alias = ${alias} and activo`),
    alias: (categoria, codigo) =>
      uno(sql`select alias as v from catalogo_rndc where categoria = ${categoria} and codigo = ${codigo}`),
    listar: (categoria, q, page) =>
      pagina<EntradaCatalogo>(
        sql`codigo, alias, descripcion`,
        sql`from catalogo_rndc where categoria = ${categoria} and activo
            ${q ? sql`and (alias ilike ${patron(q)} or descripcion ilike ${patron(q)})` : sql``}`,
        'alias',
        page,
      ),
    municipios: ({ q, departamento }, page) =>
      pagina<Municipio>(
        sql`codigo, nombre, departamento`,
        sql`from catalogo_municipio where activo
            ${q ? sql`and nombre ilike ${patron(q)}` : sql``}
            ${departamento ? sql`and departamento ilike ${patron(departamento)}` : sql``}`,
        'codigo',
        page,
      ),
    existeMunicipio: async (codigo) =>
      (await uno(sql`select codigo as v from catalogo_municipio where codigo = ${codigo} and activo`)) !== null,
  };
}

export interface ContextoRepos {
  tenantId: string;
  ambiente: 'pruebas' | 'produccion';
  /** Recibe cada job que debe publicarse en la cola DESPUÉS de confirmar la transacción. */
  alEncolar: (jobId: string) => void;
}

function puntoDeGuardado(trx: TenantTx): Repos['puntoDeGuardado'] {
  let n = 0;
  return async (fn) => {
    const nombre = sql.raw(`punto_${++n}`);
    await sql`savepoint ${nombre}`.execute(trx);
    try {
      const resultado = await fn();
      await sql`release savepoint ${nombre}`.execute(trx);
      return resultado;
    } catch (error) {
      await sql`rollback to savepoint ${nombre}`.execute(trx);
      throw error;
    }
  };
}

function jobs(trx: TenantTx, ctx: ContextoRepos): Jobs {
  return {
    async encolar(j) {
      const config = await sql`select 1 from tenant_rndc_config where ambiente = ${ctx.ambiente} and activo`.execute(trx);
      if (!config.rows.length) throw regla(`El RNDC no está configurado para el ambiente ${ctx.ambiente}`);
      // Un job activo se reutiliza; uno terminado se reactiva (reintento tras rechazo o nueva sincronización).
      const res = await sql<{ id: string }>`
        insert into rndc_job (tenant_id, proceso, documento_tipo, documento_id, clave, ambiente)
        values (${ctx.tenantId}, ${j.proceso}, ${j.documentoTipo}, ${j.documentoId}, ${j.clave}, ${ctx.ambiente})
        on conflict (tenant_id, proceso, clave, ambiente) do update
          set estado = 'EN_COLA', intentos = 0, proximo_intento_at = null, ultimo_error = null,
              documento_id = excluded.documento_id
          where rndc_job.estado in ('OK', 'RECHAZADO', 'DLQ')
        returning id`.execute(trx);
      const nuevo = res.rows[0];
      if (nuevo) {
        ctx.alEncolar(nuevo.id);
        return { jobId: nuevo.id, estado: 'EN_COLA' };
      }
      const activo = await sql<{ id: string; estado: 'EN_COLA' | 'PROCESANDO' | 'ERROR_REINTENTABLE' }>`
        select id, estado from rndc_job
        where proceso = ${j.proceso} and clave = ${j.clave} and ambiente = ${ctx.ambiente}`.execute(trx);
      const job = activo.rows[0];
      if (!job) throw conflicto('No fue posible encolar la radicación');
      ctx.alEncolar(job.id); // volver a publicar es seguro: el worker es idempotente por job
      return { jobId: job.id, estado: job.estado };
    },
  };
}

/** Todos los repositorios de una petición, sobre la misma transacción del tenant. */
export function crearRepos(trx: TenantTx, ctx: ContextoRepos): Repos {
  const store = <T extends { id: string }>(nombre: keyof typeof TABLAS): Store<T> =>
    new TablaStore<T>(trx, TABLAS[nombre].tabla, TABLAS[nombre].columnas, ctx.tenantId);
  const tenant = async (): Promise<Tenant> => {
    const t = await trx
      .selectFrom('tenant')
      .select(['id', 'nit', 'razon_social', 'prefijo_consecutivo'])
      .executeTakeFirstOrThrow();
    return { id: t.id, nit: t.nit, razonSocial: t.razon_social, prefijoConsecutivo: t.prefijo_consecutivo };
  };
  return {
    terceros: store('terceros'),
    sedes: store('sedes'),
    vehiculos: store('vehiculos'),
    conductores: store('conductores'),
    clientes: store('clientes'),
    tarifas: store('tarifas'),
    viajes: store('viajes'),
    remesas: store('remesas'),
    manifiestos: store('manifiestos'),
    manifiestoRemesas: store('manifiestoRemesas'),
    cumplidosRemesa: store('cumplidosRemesa'),
    cumplidosManifiesto: store('cumplidosManifiesto'),
    jobsConsulta: store('jobsConsulta'),
    transacciones: store('transacciones'),
    usuarios: store('usuarios'),
    parametros: new KyselyParametroRepository(trx, ctx.tenantId),
    catalogos: catalogos(trx),
    puntoDeGuardado: puntoDeGuardado(trx),
    jobs: jobs(trx, ctx),
    tenant,
    ambienteRndc: () => ctx.ambiente,
    siguienteConsecutivo: async (tipo) => `${(await tenant()).prefijoConsecutivo}${await nextConsecutivo(trx, tipo)}`,
  };
}
