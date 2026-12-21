import type { Ambiente } from '@poseidon/rndc-client';

/**
 * Transporte SOAP hacia el RNDC según el ambiente del job (POSEIDON_Guia_Deploy_RNDC_Backend.md, apartado 4.2).
 * No toca el XML, los encabezados SOAP ni el resolver oficial: solo sustituye la URL FINAL y, en pruebas,
 * agrega la autenticación Basic del proxy.
 *
 * - pruebas: el POST va al proxy HTTPS de la VPS en Bogotá (IP colombiana), con Basic del secreto del proxy.
 * - produccion: conexión directa a los tres destinos oficiales; sin proxy y sin leer el secreto del proxy.
 */

/** Único endpoint de proxy admitido en pruebas (endpoint completo, no un host al que se le concatena una ruta). */
export const PROXY_PRUEBAS_URL = 'https://rndc-pruebas.poseidonrndc.com/ws';
/** Host que el resolver oficial genera en pruebas; solo ese puede ser sustituido por el proxy. */
export const HOST_RNDC_PRUEBAS = 'rndcpruebas.mintransporte.gov.co';

/** Destinos oficiales de producción (rutas actuales del cliente). */
export const DESTINOS_PRODUCCION: ReadonlySet<string> = new Set([
  'http://rndcws2.mintransporte.gov.co:8080/soap/IBPMServices',
  'http://plc.mintransporte.gov.co:8080/soap/IBPMServices',
  'http://rndcws.mintransporte.gov.co:8080/soap/IBPMServices',
]);

export type LeerSecreto = (arn: string) => Promise<{ username: string; password: string }>;

export interface OpcionesTransporte {
  ambiente: Ambiente;
  env: Record<string, string | undefined>;
  leerSecreto: LeerSecreto;
  /** `fetch` real; se inyecta en las pruebas. */
  base?: typeof fetch;
  ahora?: () => number;
}

const TTL_SECRETO_MS = 5 * 60_000;
const cache = new Map<string, { basic: string; vence: number }>();

/** Solo para pruebas automatizadas. */
export const limpiarCacheProxy = (): void => cache.clear();

async function basicDelProxy(arn: string, leerSecreto: LeerSecreto, ahora: () => number): Promise<string> {
  const guardado = cache.get(arn);
  if (guardado && guardado.vence > ahora()) return guardado.basic;
  const { username, password } = await leerSecreto(arn);
  if (!username || !password || username.includes(':')) throw new Error('Secreto del proxy inválido');
  const basic = 'Basic ' + Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  cache.set(arn, { basic, vence: ahora() + TTL_SECRETO_MS });
  return basic;
}

/** Devuelve un `fetch` con el que el cliente SOAP solo puede llegar a los destinos aprobados del ambiente. */
export function crearFetchRndc(o: OpcionesTransporte): typeof fetch {
  const base = o.base ?? fetch;
  const ahora = o.ahora ?? Date.now;
  return async (input, init) => {
    if (typeof input !== 'string' && !(input instanceof URL)) throw new Error('Se esperaba una URL para el cliente SOAP');
    if (init?.method?.toUpperCase() !== 'POST') throw new Error('Se requiere POST SOAP');
    const original = new URL(String(input));
    const headers = new Headers(init.headers);
    headers.delete('Authorization'); // nunca se reenvía una autorización que no sea la del proxy

    let destino: string;
    if (o.ambiente === 'pruebas') {
      if (original.hostname !== HOST_RNDC_PRUEBAS) throw new Error('Destino RNDC de pruebas no permitido');
      if (o.env.RNDC_PROXY_SOAP_URL !== PROXY_PRUEBAS_URL) throw new Error('RNDC_PROXY_SOAP_URL ausente o no permitida');
      const arn = o.env.RNDC_PROXY_SECRET_ARN;
      if (!arn) throw new Error('Falta RNDC_PROXY_SECRET_ARN');
      headers.set('Authorization', await basicDelProxy(arn, o.leerSecreto, ahora));
      destino = PROXY_PRUEBAS_URL;
    } else if (o.ambiente === 'produccion') {
      if (!DESTINOS_PRODUCCION.has(original.href)) throw new Error('Destino RNDC de producción no permitido');
      destino = original.href;
    } else {
      throw new Error('Ambiente RNDC inválido');
    }
    return base(destino, { ...init, headers, redirect: 'error' });
  };
}
