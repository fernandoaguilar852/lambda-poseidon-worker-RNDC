import { ChangeMessageVisibilityCommand, SQSClient } from '@aws-sdk/client-sqs';
import { ambienteRndc, colaPorDefecto, conexion } from '@poseidon/aws';
import type { Context, ScheduledEvent, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { leerHosts } from './hosts.js';
import { consumir, republicarPendientes, type Aplazar } from './lambda.js';
import type { Dependencias } from './motor.js';
import { secretosPorDefecto } from './secretos.js';

const entero = (nombre: string, porDefecto: number) => {
  const n = Number(process.env[nombre] ?? porDefecto);
  return Number.isInteger(n) && n > 0 ? n : porDefecto;
};

const db = conexion({ urlLocal: 'DATABASE_URL_APP', secretArn: 'DB_APP_SECRET_ARN' });
const dbProgramador = conexion({ urlLocal: 'DATABASE_URL_SCHEDULER', secretArn: 'DB_SCHEDULER_SECRET_ARN' });

function dependencias(): Dependencias {
  const hosts = leerHosts(process.env.RNDC_HOSTS_JSON, ambienteRndc());
  return {
    db,
    secretos: secretosPorDefecto,
    cola: colaPorDefecto,
    config: {
      ambiente: ambienteRndc(),
      local: !process.env.AWS_LAMBDA_FUNCTION_NAME,
      permitirRefLocal: process.env.RNDC_PERMITIR_REF_LOCAL === '1',
      maxIntentos: entero('RNDC_MAX_INTENTOS', 5),
      // Con el proxy de pruebas, Nginx espera hasta 60 s al RNDC: el cliente debe esperar más que eso.
      timeoutMs: entero('RNDC_TIMEOUT_MS', 30_000),
      leaseSegundos: entero('RNDC_LEASE_SEGUNDOS', 300),
      esperaBaseSegundos: entero('RNDC_ESPERA_BASE_SEGUNDOS', 30),
      ...(hosts && { hosts }),
    },
  };
}

let sqs: SQSClient | undefined;

const aplazar: Aplazar = async (receiptHandle, segundos) => {
  const QueueUrl = process.env.RNDC_QUEUE_URL;
  if (!QueueUrl) return;
  await (sqs ??= new SQSClient({})).send(
    new ChangeMessageVisibilityCommand({ QueueUrl, ReceiptHandle: receiptHandle, VisibilityTimeout: segundos }),
  );
};

/** Una sola Lambda: consume la cola y, con una regla programada, republica pendientes. */
export async function handler(event: SQSEvent | ScheduledEvent, context: Context): Promise<SQSBatchResponse | void> {
  if ('Records' in event) return consumir(dependencias(), event, aplazar, () => context.getRemainingTimeInMillis());
  const publicados = await republicarPendientes({
    programador: dbProgramador,
    db,
    cola: colaPorDefecto,
    margenSegundos: entero('RNDC_MARGEN_REPUBLICAR_SEGUNDOS', 900),
    leaseSegundos: entero('RNDC_LEASE_SEGUNDOS', 300),
  });
  console.log(JSON.stringify({ level: 'info', origen: 'republicador', publicados }));
}
