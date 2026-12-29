import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { createRndcClient } from '../src/rndc-client/index.js';
import { ambienteRndc } from '../src/aws/queue.js';
import { crearFetchRndc, limpiarCacheProxy, PROXY_PRUEBAS_URL } from '../src/worker/transporte.js';

const ENV_OK = { RNDC_PROXY_SOAP_URL: PROXY_PRUEBAS_URL, RNDC_PROXY_SECRET_ARN: 'arn:aws:secretsmanager:us-east-1:1:secret:proxy-x' };
const BASIC = 'Basic ' + Buffer.from('poseidon-worker:clave-proxy').toString('base64');
const XML = '<root><x>1</x></root>';
const RESP = '<?xml version="1.0"?><root><ingresoid>900000001</ingresoid></root>';

interface Llamada { url: string; init: RequestInit & { headers: Headers } }
function simulado(respuesta = '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><AtenderMensajeRNDCResponse><return>' + RESP.replace(/</g, '&lt;') + '</return></AtenderMensajeRNDCResponse></s:Body></s:Envelope>') {
  const llamadas: Llamada[] = [];
  const base = (async (url: string, init: RequestInit & { headers: Headers }) => {
    llamadas.push({ url, init });
    return new Response(respuesta, { status: 200 });
  }) as unknown as typeof fetch;
  return { llamadas, base };
}
function secretos(contenido = { username: 'poseidon-worker', password: 'clave-proxy' }) {
  const leidos: string[] = [];
  return { leidos, leer: async (arn: string) => (leidos.push(arn), contenido) };
}
const post = (f: typeof fetch, url: string, headers: Record<string, string> = {}) =>
  f(url, { method: 'POST', headers: { 'Content-Type': 'text/xml; charset=ISO-8859-1', SOAPAction: '"urn:BPMServicesIntf-IBPMServices#AtenderMensajeRNDC"', ...headers }, body: new Uint8Array([1, 2, 3]) });

beforeEach(() => limpiarCacheProxy());

describe('pruebas (proxy)', () => {
  it('envía a la URL exacta del proxy, POST, con Basic del secreto y conserva SOAPAction, Content-Type y cuerpo', async () => {
    const s = simulado(); const sec = secretos();
    const f = crearFetchRndc({ ambiente: 'pruebas', env: ENV_OK, leerSecreto: sec.leer, base: s.base });
    await post(f, 'http://rndcpruebas.mintransporte.gov.co:8080/soap/IBPMServices');
    assert.equal(s.llamadas.length, 1);
    const { url, init } = s.llamadas[0]!;
    assert.equal(url, 'https://rndc-pruebas.poseidonrndc.com/ws');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.get('Authorization'), BASIC);
    assert.equal(init.headers.get('Content-Type'), 'text/xml; charset=ISO-8859-1');
    assert.match(init.headers.get('SOAPAction') ?? '', /AtenderMensajeRNDC/);
    assert.deepEqual([...(init.body as Uint8Array)], [1, 2, 3]);
    assert.equal(init.redirect, 'error');
    assert.deepEqual(sec.leidos, [ENV_OK.RNDC_PROXY_SECRET_ARN]);
  });
  it('descarta una Authorization que venga del cliente y usa solo la del proxy', async () => {
    const s = simulado();
    const f = crearFetchRndc({ ambiente: 'pruebas', env: ENV_OK, leerSecreto: secretos().leer, base: s.base });
    await post(f, 'http://rndcpruebas.mintransporte.gov.co:8080/soap/IBPMServices', { Authorization: 'Bearer otro' });
    assert.equal(s.llamadas[0]!.init.headers.get('Authorization'), BASIC);
  });
  it('lee el secreto una sola vez dentro del TTL', async () => {
    const s = simulado(); const sec = secretos();
    const f = crearFetchRndc({ ambiente: 'pruebas', env: ENV_OK, leerSecreto: sec.leer, base: s.base });
    await post(f, 'http://rndcpruebas.mintransporte.gov.co:8080/soap/IBPMServices');
    await post(f, 'http://rndcpruebas.mintransporte.gov.co:8080/soap/IBPMServices');
    assert.equal(sec.leidos.length, 1);
  });
  it('rechaza URL de proxy distinta, ARN ausente, secreto inválido, destino distinto y método no POST; sin tráfico', async () => {
    const s = simulado();
    const mk = (env: Record<string, string | undefined>, leer = secretos().leer) => crearFetchRndc({ ambiente: 'pruebas', env, leerSecreto: leer, base: s.base });
    const ok = 'http://rndcpruebas.mintransporte.gov.co:8080/soap/IBPMServices';
    await assert.rejects(post(mk({ ...ENV_OK, RNDC_PROXY_SOAP_URL: 'https://otro.example.com/ws' }), ok), /no permitida/);
    await assert.rejects(post(mk({ RNDC_PROXY_SOAP_URL: PROXY_PRUEBAS_URL }), ok), /RNDC_PROXY_SECRET_ARN/);
    await assert.rejects(post(mk(ENV_OK, async () => ({ username: '', password: '' })), ok), /inválido/);
    await assert.rejects(post(mk(ENV_OK), 'http://evil.example.com:8080/soap/IBPMServices'), /no permitido/);
    await assert.rejects(post(mk(ENV_OK), 'http://rndcws2.mintransporte.gov.co:8080/soap/IBPMServices'), /no permitido/);
    await assert.rejects(mk(ENV_OK)(ok, { method: 'GET' }), /POST/);
    assert.equal(s.llamadas.length, 0);
  });
  it('el mensaje de error no incluye la clave del proxy', async () => {
    const f = crearFetchRndc({ ambiente: 'pruebas', env: ENV_OK, leerSecreto: async () => { throw new Error('AccessDenied'); }, base: simulado().base });
    await assert.rejects(post(f, 'http://rndcpruebas.mintransporte.gov.co:8080/soap/IBPMServices'), (e: Error) => !/clave-proxy/.test(e.message));
  });
});

describe('producción (directo)', () => {
  const destinos = [
    'http://rndcws2.mintransporte.gov.co:8080/soap/IBPMServices',
    'http://plc.mintransporte.gov.co:8080/soap/IBPMServices',
    'http://rndcws.mintransporte.gov.co:8080/soap/IBPMServices',
  ];
  for (const d of destinos) {
    it(`va directo a ${d}, sin Basic y sin leer el secreto del proxy`, async () => {
      const s = simulado(); const sec = secretos();
      const f = crearFetchRndc({ ambiente: 'produccion', env: ENV_OK, leerSecreto: sec.leer, base: s.base });
      await post(f, d, { Authorization: 'Basic abc' });
      assert.equal(s.llamadas[0]!.url, d);
      assert.equal(s.llamadas[0]!.init.headers.get('Authorization'), null);
      assert.equal(sec.leidos.length, 0);
      assert.equal(s.llamadas[0]!.init.redirect, 'error');
    });
  }
  it('rechaza destinos no oficiales, el proxy y el host de pruebas', async () => {
    const s = simulado();
    const f = crearFetchRndc({ ambiente: 'produccion', env: ENV_OK, leerSecreto: secretos().leer, base: s.base });
    for (const d of ['https://rndc-pruebas.poseidonrndc.com/ws', 'http://rndcpruebas.mintransporte.gov.co:8080/soap/IBPMServices', 'http://evil.example.com:8080/soap/IBPMServices', 'http://rndcws2.mintransporte.gov.co:8080/otra-ruta']) {
      await assert.rejects(post(f, d), /no permitido/);
    }
    assert.equal(s.llamadas.length, 0);
  });
});

describe('selector de ambiente y cliente SOAP', () => {
  const previo = process.env.RNDC_AMBIENTE;
  it('acepta solo pruebas o produccion; ausente o inválido falla (nunca cae a producción)', () => {
    for (const bueno of ['pruebas', 'produccion'] as const) { process.env.RNDC_AMBIENTE = bueno; assert.equal(ambienteRndc(), bueno); }
    for (const malo of [undefined, '', 'Produccion', 'prod', 'test']) {
      if (malo === undefined) delete process.env.RNDC_AMBIENTE; else process.env.RNDC_AMBIENTE = malo;
      assert.throws(() => ambienteRndc(), /inválido o ausente/);
    }
    if (previo === undefined) delete process.env.RNDC_AMBIENTE; else process.env.RNDC_AMBIENTE = previo;
  });
  it('el cliente RNDC real, en pruebas, termina en el proxy con el XML intacto y registra la URL efectiva', async () => {
    const s = simulado(); const trans: { url: string }[] = [];
    const cliente = createRndcClient({
      ambiente: 'pruebas', credentials: { username: 'u', password: 'p' },
      fetch: crearFetchRndc({ ambiente: 'pruebas', env: ENV_OK, leerSecreto: secretos().leer, base: s.base }),
      onTransaccion: (t) => trans.push(t),
    });
    const r = await cliente.registrar({ procesoid: 11, variables: { NUMIDTERCERO: '123' } });
    assert.equal(r.ingresoid, '900000001');
    assert.equal(s.llamadas[0]!.url, PROXY_PRUEBAS_URL);
    const cuerpo = Buffer.from(s.llamadas[0]!.init.body as Uint8Array).toString('latin1');
    assert.match(cuerpo, /&lt;procesoid&gt;11&lt;\/procesoid&gt;/); // el XML va escapado dentro del sobre SOAP, sin cambios
    assert.match(cuerpo, /AtenderMensajeRNDC/);
    assert.ok(trans.length === 1);
  });
});

describe('codigo de linea del vehiculo', () => {
  it('envia solo la linea cuando el catalogo la guarda como marca:linea, y no toca un codigo simple', async () => {
    const { codigoLineaRndc } = await import('../src/core/rndc/vehiculo.js');
    assert.equal(codigoLineaRndc('23:8'), '8');
    assert.equal(codigoLineaRndc('993:1'), '1');
    assert.equal(codigoLineaRndc('154'), '154');
    assert.equal(codigoLineaRndc(null), null);
    assert.equal(codigoLineaRndc(undefined), undefined);
  });
  it('variablesVehiculo usa la linea sin la marca y deja intactos los demas codigos', async () => {
    const { variablesVehiculo } = await import('../src/core/rndc/vehiculo.js');
    const v = { placa: 'SRZ423', esRemolque: false, configuracion: '50', marca: '23', linea: '23:8', anioFabricacion: 2003, combustible: '1',
      pesoVacioKg: 3000, color: null, carroceria: '1', soatAseguradoraNit: '8600021846', soatNumero: '4370311300', soatVence: '2027-07-07' };
    const t = { tipoId: 'C', numId: '37546302' };
    const r = variablesVehiculo('9018605600', v as never, t as never, t as never);
    assert.equal(r.CODLINEAVEHICULOCARGA, '8');
    assert.equal(r.CODMARCAVEHICULOCARGA, '23');
    assert.equal(r.CODCONFIGURACIONUNIDADCARGA, '50');
    assert.equal(r.CODTIPOCOMBUSTIBLE, '1');
    assert.equal(r.NUMNITASEGURADORASOAT, '8600021846');
    assert.equal(r.FECHAVENCIMIENTOSOAT, '07/07/2027');
    assert.ok(!('CODCOLORVEHICULOCARGA' in r), 'el color no se envia si no hay');
  });
});

describe('capacidad de carga del vehiculo', () => {
  const base = { placa: 'NUX813', esRemolque: false, marca: '23', linea: '23:8', anioFabricacion: 2015, combustible: '1',
    pesoVacioKg: 5000, color: null, carroceria: '1', soatAseguradoraNit: '8909034079', soatNumero: '1', soatVence: '2027-06-30' };
  const t = { tipoId: 'C', numId: '80664117' };
  it('envia CAPACIDADUNIDADCARGA solo en las configuraciones que la exigen y si hay capacidad', async () => {
    const { variablesVehiculo } = await import('../src/core/rndc/vehiculo.js');
    const con = (configuracion: string, capacidadKg: number | null) =>
      variablesVehiculo('9018605600', { ...base, configuracion, capacidadKg } as never, t as never, t as never);
    assert.equal(con('50', 5000).CAPACIDADUNIDADCARGA, 5000);
    assert.equal(con('50', 4999.6).CAPACIDADUNIDADCARGA, 5000);
    assert.ok(!('CAPACIDADUNIDADCARGA' in con('50', null)), 'sin capacidad no se envia');
    assert.ok(!('CAPACIDADUNIDADCARGA' in con('2', 5000)), 'configuracion que no la exige');
  });
});

describe('procesos del worker', () => {
  it('registra los procesos de remesa, manifiesto, cumplidos, anulaciones, terceros y vehiculos', async () => {
    const { PROCESOS } = await import('../src/worker/motor.js');
    assert.deepEqual(Object.keys(PROCESOS).map(Number).sort((a, b) => a - b), [3, 4, 5, 6, 9, 11, 12, 32]);
  });
});
