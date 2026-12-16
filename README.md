# Worker RNDC (Poseidon)

Lambda `poseidon-rndc-worker-prod` (handler `index.handler`). **No tiene API Gateway ni Function URL.** La invocan:

- **Cola SQS** `poseidon-rndc-queue` (lote de 1, `ReportBatchItemFailures`, concurrencia máxima 2): toma el job, arma el XML,
  llama al RNDC por SOAP, guarda la bitácora (`rndc_transaccion`) y actualiza el job y el documento.
- **Regla programada** `poseidon-rndc-republish-prod` (`rate(5 minutes)`): republica los jobs que quedaron sin mensaje
  en la cola, usando el rol de BD `poseidon_scheduler` (solo lectura limitada de `rndc_job`).

Procesos: 3 remesa, 4 manifiesto, 5 cumplido de remesa, 6 cumplido de manifiesto, 11 tercero (con sedes y licencia), 12 vehículo.
Estados del job: `EN_COLA → PROCESANDO → OK | RECHAZADO | ERROR_REINTENTABLE → DLQ`. El estado se consulta con `GET /v1/jobs/{id}`
y el detalle de cada llamada con `GET /v1/rndc/transacciones`.

## Disparadores DESHABILITADOS por defecto
La guía exige crearlos apagados. El parámetro `HabilitarDisparadores` vale `false`; **solo se cambia a `true` con aprobación
del responsable técnico** y con el RNDC accesible. Mientras estén apagados, los jobs se quedan `EN_COLA`.

## Antes de activar (ver `TAREAS-LAMBDAS-RESTANTES.md`, sección 7)
1. Salida al RNDC por **TCP 8080** (HTTP, `/soap/IBPMServices`) desde la VPC; la NAT solo reenvía 443. Pruebas exige IP colombiana.
2. Secreto `poseidon/rndc/<tenantId>/pruebas` con `{"username","password"}` (solo caracteres Latin-1) y su ARN completo en `RndcTenantSecretArn`.
3. Fila en `tenant_rndc_config` (la inserta el rol dueño) con `secret_ref` **exactamente** `poseidon/rndc/<tenantId>/pruebas`.
4. Secreto del scheduler (`DbSchedulerSecretArn`) probado como `poseidon_scheduler`.
5. Cola y DLQ verificadas (visibility 720 s, retención 4 días, espera 20 s, RedrivePolicy `maxReceiveCount` 5, SSE-SQS). La DLQ no se conecta al worker.
6. `ReservedConcurrentExecutions=5` exige cuota de cuenta suficiente (quedan al menos 100 sin reservar); si el despliegue falla por eso, bajar `ConcurrenciaReservada`.

## Variables de entorno
`DB_PROXY_HOST`, `DB_NAME`, `DB_APP_SECRET_ARN`, `DB_SCHEDULER_SECRET_ARN`, `NODE_EXTRA_CA_CERTS`, `RNDC_AMBIENTE=pruebas`,
`RNDC_QUEUE_URL`, `RNDC_MAX_INTENTOS=5`, `RNDC_LEASE_SEGUNDOS=300`, `RNDC_ESPERA_BASE_SEGUNDOS=30`,
`RNDC_MARGEN_REPUBLICAR_SEGUNDOS=900`. `RNDC_HOSTS_JSON` se omite (hosts del paquete). Nunca definir `POSEIDON_DEV`,
`RNDC_PERMITIR_REF_LOCAL`, `DATABASE_URL_APP` ni `DATABASE_URL_SCHEDULER`.

## Seguridad
Rol exclusivo (no reutilizar en funciones HTTP): VPC, `GetSecretValue` solo de los secretos app, scheduler y RNDC del tenant,
y SQS sobre la cola principal. Una empresa solo puede usar su propia referencia de secreto. No se registran credenciales.

## Estructura
```
rndc-worker/
├── template.yaml  samconfig.toml  package.json  tsconfig.json  README.md
└── src/
    ├── worker/       index.ts (entrada), lambda.ts (consumir/republicar), motor.ts, procesos/ (uno por proceso RNDC)
    ├── rndc-client/  cliente SOAP/XML del RNDC
    ├── core/  db/  aws/
```

## Despliegue
```bash
cd lambdas-fuentes/rndc-worker
npm install
sam validate --lint
sam build
sam deploy        # revisar el changeset; los disparadores salen deshabilitados
```

## Notas
- **Código recuperado** del source map. El bundle desde `src/` responde igual que el original en 5 casos SQS contra la BD real
  (cuerpo inválido, tenant inválido, job inexistente, lote mixto). Las llamadas reales al RNDC **no se han probado**.
- Faltaban los archivos de tipos (`model.ts`, `schema.ts`, barriles): `src/db/schema.ts` es un reemplazo mínimo y los barriles
  de `core`, `db` y `rndc-client` se recrearon; no hay chequeo con `tsc`.
