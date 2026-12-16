import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

let cliente: SecretsManagerClient | undefined;

/**
 * Interpreta un secreto `{"username","password"}`. El error nunca incluye el contenido: el mensaje de
 * `JSON.parse` copia parte del texto y terminaría en logs.
 */
export function interpretarCredenciales(texto: string | undefined): { username: string; password: string } {
  let datos: unknown;
  try {
    datos = JSON.parse(texto ?? '');
  } catch {
    datos = undefined;
  }
  const { username, password } = (datos ?? {}) as { username?: unknown; password?: unknown };
  if (typeof username !== 'string' || !username || typeof password !== 'string' || !password) {
    throw new Error('El secreto no tiene el formato {"username","password"}');
  }
  return { username, password };
}

/** Lee un secreto del gestor de secretos. */
export async function leerCredenciales(secretId: string): Promise<{ username: string; password: string }> {
  cliente ??= new SecretsManagerClient({});
  const secret = await cliente.send(new GetSecretValueCommand({ SecretId: secretId }));
  return interpretarCredenciales(secret.SecretString);
}
