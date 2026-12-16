/**
 * Nombre del secreto con las credenciales del RNDC de un tenant y ambiente. Es la única referencia
 * válida en `tenant_rndc_config.secret_ref`: con otra, un tenant podría leer el secreto de otro.
 */
export const referenciaSecretoRndc = (tenantId: string, ambiente: 'pruebas' | 'produccion'): string => `poseidon/rndc/${tenantId}/${ambiente}`;
