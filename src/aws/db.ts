import { createDb, type Db } from '@poseidon/db';
import { leerCredenciales } from './secreto.js';

/** Nombres de las variables de entorno de una conexión. */
export interface VariablesDb {
  /** URL con clave, solo para desarrollo local. */
  urlLocal: string;
  /** Secreto con usuario y clave del rol, para Lambda. */
  secretArn: string;
}

async function conectar({ urlLocal, secretArn }: VariablesDb): Promise<Db> {
  const url = process.env[urlLocal];
  // En Lambda la clave sale siempre del gestor de secretos.
  if (url && !process.env.AWS_LAMBDA_FUNCTION_NAME) return createDb(url);
  const { DB_PROXY_HOST, DB_NAME } = process.env;
  const arn = process.env[secretArn];
  if (!DB_PROXY_HOST || !DB_NAME || !arn) throw new Error(`Faltan DB_PROXY_HOST, DB_NAME o ${secretArn}`);
  const { username, password } = await leerCredenciales(arn);
  return createDb({ host: DB_PROXY_HOST, database: DB_NAME, user: username, password, ssl: { rejectUnauthorized: true } });
}

/** Una conexión por contenedor de Lambda; si falla, el siguiente llamado reintenta. */
export function conexion(variables: VariablesDb): () => Promise<Db> {
  let cache: Promise<Db> | undefined;
  return () =>
    (cache ??= conectar(variables).catch((error: unknown) => {
      cache = undefined;
      throw error;
    }));
}
