import { leerCredenciales } from '@poseidon/aws';
import { referenciaSecretoRndc } from '@poseidon/core';
import type { Ambiente, RndcCredentials } from '@poseidon/rndc-client';

export interface SecretsPort {
  credencialesRndc(secretRef: string, ambiente: Ambiente): Promise<RndcCredentials>;
}

/** Solo desarrollo local: `secret_ref = env:RNDC_PRUEBAS` lee las credenciales de pruebas de `.env`. */
export const REF_LOCAL = 'env:RNDC_PRUEBAS';

/** La referencia del tenant y ambiente; la de desarrollo solo si el despliegue lo permite expresamente. */
export function referenciaValida(tenantId: string, ambiente: Ambiente, secretRef: string, permitirRefLocal: boolean): boolean {
  return secretRef === referenciaSecretoRndc(tenantId, ambiente) || (permitirRefLocal && secretRef === REF_LOCAL);
}

/** La referencia de desarrollo exige las dos cosas: ejecutar fuera de Lambda y permitirla expresamente. */
export const refLocalPermitida = (c: { local: boolean; permitirRefLocal?: boolean }): boolean => c.local && c.permitirRefLocal === true;

export const secretosPorDefecto: SecretsPort = {
  async credencialesRndc(secretRef, ambiente) {
    if (secretRef !== REF_LOCAL) return leerCredenciales(secretRef);
    const { RNDC_PRUEBAS_USER: username, RNDC_PRUEBAS_PASS: password, AWS_LAMBDA_FUNCTION_NAME } = process.env;
    if (AWS_LAMBDA_FUNCTION_NAME || ambiente !== 'pruebas') {
      throw new Error('Las credenciales por variable de entorno solo valen en local y en pruebas');
    }
    if (!username || !password) throw new Error('Faltan RNDC_PRUEBAS_USER y RNDC_PRUEBAS_PASS');
    return { username, password };
  },
};
