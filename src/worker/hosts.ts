import type { Ambiente, RndcHosts } from '@poseidon/rndc-client';

const CLAVES = ['expedir', 'consultas', 'general'];
const esObjeto = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `RNDC_HOSTS_JSON`: `{"pruebas":{"general":"…"},"produccion":{…}}`. Una forma distinta es un error. */
export function leerHosts(json: string | undefined, ambiente: Ambiente): Partial<RndcHosts> | undefined {
  if (!json) return undefined;
  const datos: unknown = JSON.parse(json);
  const valido =
    esObjeto(datos) &&
    Object.entries(datos).every(
      ([a, hosts]) =>
        (a === 'pruebas' || a === 'produccion') &&
        esObjeto(hosts) &&
        Object.entries(hosts).every(([k, v]) => CLAVES.includes(k) && typeof v === 'string' && v !== ''),
    );
  if (!valido) throw new Error('RNDC_HOSTS_JSON no tiene la forma {"pruebas":{...},"produccion":{...}}');
  return datos[ambiente] as Partial<RndcHosts> | undefined;
}

const HOST_PRUEBAS = 'rndcpruebas.mintransporte.gov.co';

/** En `pruebas` (y siempre desde local) solo se admite el host de pruebas; en local, además, localhost. */
export function validarHosts(hosts: Partial<RndcHosts> | undefined, ambiente: Ambiente, local: boolean): void {
  if (ambiente === 'produccion' && !local) return;
  for (const host of Object.values(hosts ?? {})) {
    const { hostname } = new URL(/^https?:\/\//.test(host) ? host : `http://${host}`);
    if (hostname === HOST_PRUEBAS || (local && (hostname === '127.0.0.1' || hostname === 'localhost'))) continue;
    throw new Error(`Host del RNDC no permitido en ${ambiente}: ${hostname}`);
  }
}
