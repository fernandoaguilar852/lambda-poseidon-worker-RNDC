import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import { PublicacionParcial, type MensajeJob, type QueuePort } from '@poseidon/core';

/** Ambiente RNDC de este despliegue. Estricto: sin valor válido falla antes de enviar tráfico (nunca cae a producción). */
export function ambienteRndc(): 'pruebas' | 'produccion' {
  const a = process.env.RNDC_AMBIENTE;
  if (a !== 'pruebas' && a !== 'produccion') throw new Error('RNDC_AMBIENTE inválido o ausente');
  return a;
}

export class SqsQueue implements QueuePort {
  constructor(
    private readonly url: string,
    private readonly client: Pick<SQSClient, 'send'> = new SQSClient({}),
  ) {}

  async publicar(mensajes: MensajeJob[], esperaSegundos?: number): Promise<void> {
    const espera = esperaSegundos === undefined ? {} : { DelaySeconds: Math.min(Math.ceil(esperaSegundos), 900) };
    const rechazados: string[] = [];
    for (let i = 0; i < mensajes.length; i += 10) {
      const res = await this.client.send(
        new SendMessageBatchCommand({
          QueueUrl: this.url,
          Entries: mensajes.slice(i, i + 10).map((m) => ({ Id: m.jobId, MessageBody: JSON.stringify(m), ...espera })),
        }),
      );
      rechazados.push(...(res.Failed ?? []).map((f) => f.Id!));
    }
    // Se intentan todos los lotes antes de avisar.
    if (rechazados.length) throw new PublicacionParcial(rechazados);
  }
}

let cache: QueuePort | undefined;

export function colaPorDefecto(): QueuePort {
  if (cache) return cache;
  const url = process.env.RNDC_QUEUE_URL;
  if (url) return (cache = new SqsQueue(url));
  if (process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('Falta RNDC_QUEUE_URL');
  // Desarrollo local sin cola: el job queda en la tabla rndc_job.
  return (cache = { publicar: async () => {} });
}
