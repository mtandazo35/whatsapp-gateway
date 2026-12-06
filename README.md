# whatsapp-gateway

Gateway REST de WhatsApp: **NestJS + Baileys**, frontend web mínimo y SSL automático con
**Caddy + Let's Encrypt**. Se instala con un comando en Debian/Ubuntu y expone una API con
autenticación por token para enviar mensajes y archivos desde tus sistemas.

| Documento | Para qué |
|---|---|
| Este README | Instalar, primer login, visión general |
| [docs/API.md](docs/API.md) | Referencia completa de endpoints con ejemplos y errores |
| [docs/SEGURIDAD.md](docs/SEGURIDAD.md) | Modelo de seguridad: auth, roles, anti-SSRF, subidas, CSP, límites |
| [docs/OPERACION.md](docs/OPERACION.md) | Actualizar, respaldar, restaurar, diagnosticar |
| [CHANGELOG.md](CHANGELOG.md) | Qué cambia en cada versión y qué exige al actualizar |

> ⚠️ Baileys es un cliente **no oficial** de WhatsApp Web. WhatsApp puede limitar o
> bloquear números que lo usan, con más probabilidad cuanto más automatizado sea el
> tráfico. Para mensajería crítica la opción con garantías es la WhatsApp Business
> Cloud API oficial. Este gateway simula tiempos humanos de escritura y cachea las
> consultas de perfil para reducir el riesgo, pero no lo elimina.

## Stack

- **API**: NestJS 10 + Baileys ≥ 7.0.0-rc.12, colas con Bull sobre Redis.
- **Frontend**: HTML + Bootstrap 5 + JS vanilla, sin build step. Incluye pestaña de administración.
- **Datos**: PostgreSQL 16 (usuarios, sesiones, historial) y Redis 7 (colas, idempotencia).
- **Borde**: Caddy 2 con TLS automático, CSP y cabeceras de seguridad.
- **Empaquetado**: Docker Compose; solo Caddy publica puertos (80/443).

## Requisitos

- Servidor **Debian o Ubuntu** reciente con acceso `root` (o `sudo`).
- **Dominio** con registro `A` apuntando a la IP del servidor (`wa.miempresa.com → 1.2.3.4`).
  Sin dominio no hay certificado ni HTTPS.
- **Puertos 80 y 443** abiertos hacia el servidor.
- RAM: cuenta unos 100 MB por sesión de WhatsApp conectada, más ~600 MB para el stack.

## Instalación

```bash
git clone https://github.com/mtandazo35/whatsapp-gateway.git
cd whatsapp-gateway
sudo bash install.sh
```

El instalador:

1. Pide el dominio (o lo lee de `.env`) y avisa si no resuelve a esta IP.
2. Instala Docker y el plugin compose si faltan.
3. Genera `.env` con contraseña de PostgreSQL, `JWT_SECRET` y el **administrador inicial**.
4. Levanta `postgres`, `redis`, `api` y `web`.
5. Espera a que la API responda y a que Caddy emita el certificado.
6. Ofrece instalar el cron diario de respaldo.
7. Imprime la URL y **el usuario y la contraseña del administrador**. Guárdalos.

Modo no interactivo: `DOMAIN=wa.miempresa.com sudo -E bash install.sh`.

El esquema de la base lo crean y actualizan las migraciones al arrancar; no hay que tocar
`DB_SYNC`. Detalles en [docs/OPERACION.md](docs/OPERACION.md#primer-arranque).

## Primeros pasos

### Desde el navegador

Abre `https://<dominio>/`, entra con el administrador y:

1. **Sesion** → *Vincular WhatsApp* → escanea el QR con el teléfono. El modal se cierra solo
   al conectar y la sesión queda guardada: se reconecta sola tras reinicios.
2. **Mensaje** / **Archivo** → elige el país, escribe el número nacional (sin el 0 inicial;
   el panel valida los dígitos y completa el código) y envía un texto, un archivo o una URL.
3. **Historial** → estado de cada envío: en cola, enviado, entregado, leído o fallido.

### Desde tu sistema

```bash
# 1. Token (caduca a las 8 h)
TOKEN=$(curl -s -X POST https://<dominio>/api/user/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@<dominio>","password":"<la de install.sh>"}' | jq -r .token)

# 2. Crear una sesión y obtener su QR (data URL PNG) para escanear
curl -s -X POST https://<dominio>/api/session -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d '{"nameSession":"ventas"}'
curl -s https://<dominio>/api/whatsapp/qr/<sessionId> -H "Authorization: Bearer $TOKEN"

# 3. Enviar (responde 202: aceptado, no entregado)
curl -s -X POST https://<dominio>/api/whatsapp/send -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -H "Idempotency-Key: $(uuidgen)" \
  -d '{"sessionId":"<sessionId>","number":"593987654321","message":"Hola"}'
# -> { "status":"queued", "messageId":"0b1f...", "jobId":"0b1f..." }

# 4. Consultar el estado
curl -s https://<dominio>/api/messages/0b1f... -H "Authorization: Bearer $TOKEN"
# -> { ..., "status":"delivered", "sent":true, "waMessageId":"3EB0..." }
```

Un usuario `USUARIO` solo ve y usa sus propias sesiones; crea uno por integración con
`POST /api/user` y evita repartir el token del administrador.

Si el servidor solo se alcanza desde una red de confianza y no quieres pantalla de login,
`AUTH_DISABLED=true` en `.env` quita el login del panel y de la API (toda petición sin token
actúa como administrador). Lee antes la sección correspondiente de
[docs/SEGURIDAD.md](docs/SEGURIDAD.md#modo-sin-login-auth_disabledtrue).

## Mapa de la API

Todas con `Authorization: Bearer` salvo las marcadas 🔓. Detalle, cuerpos y errores en
[docs/API.md](docs/API.md).

| Método | Ruta | Descripción |
|---|---|---|
| POST 🔓 | `/user/login` | Token JWT |
| GET / PATCH | `/user/me` | Perfil propio |
| CRUD (admin) | `/user`, `/user/:id` | Gestión de usuarios y roles |
| POST / GET | `/session` | Crear y listar sesiones propias (admin: todas) |
| GET / PATCH / DELETE | `/session/:id` | Detalle, activar/desactivar, borrado lógico |
| GET | `/whatsapp/qr/:sessionId` | QR para vincular |
| GET | `/whatsapp/status-sessions` | Estado de conexión de las sesiones visibles |
| GET | `/whatsapp/session/:sessionId/info` | Número, nombre y foto (cacheado 5 min) |
| POST | `/whatsapp/send` | Texto → 202 `queued` |
| POST | `/whatsapp/send-media/url` | Archivo desde URL pública → 202 |
| POST | `/whatsapp/send-media/file` | Archivos multipart (10 × 25 MB) → 202 |
| GET | `/whatsapp/check-number` | ¿El número tiene WhatsApp? |
| DELETE | `/whatsapp/session/:sessionId` | Logout y borrado de credenciales |
| POST | `/whatsapp/messages/:id/retry` | Reintenta un envío fallido (texto o URL) |
| GET    | `/messages`, `/messages/:id` | Historial y estado de un envío (`?status=`) |
| GET (admin) | `/status` | Sesiones, colas, mensajes 24 h, webhooks, alertas |
| GET / POST (admin) | `/webhooks/events`, `/webhooks/events/:id/replay` | Eventos salientes y reenvío |
| GET 🔓 | `/health`, `/ready` | Liveness y readiness (BD + Redis) |

## Seguridad en dos párrafos

Toda ruta exige token y el guard comprueba en cada petición que el usuario exista y siga
activo, así que desactivar un usuario lo deja fuera al instante. Los roles los aplica el
servidor; nadie elige el suyo. Cada sesión tiene dueño y responder 403 a quien no lo sea
es la regla, aunque conozca el `sessionId`.

Las URLs que el gateway descarga se validan contra redes internas y redirecciones; las
subidas se guardan con nombre UUID y límites; el frontend escapa todo lo que viene de la
API y Caddy impone CSP. El login admite 10 intentos por minuto y IP, los envíos 120. Lo que
no cubre (rotación de secreto, auditoría por usuario, bloqueo del número por WhatsApp) está
escrito en [docs/SEGURIDAD.md](docs/SEGURIDAD.md#lo-que-este-modelo-no-cubre).

## Webhook saliente

Define `WEBHOOK_URL` (https; `WEBHOOK_ALLOW_HTTP=true` si el receptor está en tu red) y
opcionalmente `WEBHOOK_SECRET` para firma HMAC-SHA256 en `X-Signature`. Recibirás `POST` por
cada mensaje entrante, cambio de estado de un envío y apertura o cierre de sesión. Los eventos
se guardan antes de enviarse, se reintentan hasta 10 veces y los fallidos se reenvían desde
`/webhooks/events` o la pestaña Administración. Formato y verificación en
[docs/API.md](docs/API.md#webhook-saliente).

## Variables de entorno (`.env`)

| Variable | Descripción |
|---|---|
| `DOMAIN` | Dominio público. **Requerido.** |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | BD interna (las genera el instalador). |
| `DB_SYNC` | `false`. Solo `true` en desarrollo: altera tablas al vuelo. |
| `DB_MIGRATIONS` | `true`: aplica las migraciones pendientes al arrancar. |
| `RATE_LIMIT_GLOBAL_PER_MIN` / `_LOGIN_` / `_SEND_` | Peticiones por IP y minuto (600 / 10 / 120). |
| `JWT_SECRET` | Mínimo 32 caracteres. Sin él la API no arranca. |
| `JWT_EXPIRES_IN` | Vida del token (`8h`). |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Administrador inicial; solo con la tabla de usuarios vacía. |
| `CORS_ORIGIN` | Orígenes permitidos, separados por coma. Vacío = CORS desactivado. |
| `WEBHOOK_URL` / `WEBHOOK_SECRET` | Webhook saliente opcional (https). |
| `WEBHOOK_ALLOW_HTTP` | `true` para permitir un receptor `http://` en tu red. |
| `BACKUP_ENCRYPT_PASSPHRASE` | Cifra los respaldos (el instalador la genera). Guárdala fuera del servidor. |
| `BACKUP_REMOTE_DEST` / `BACKUP_SSH_KEY` | Destino rsync/ssh para copiar el respaldo fuera del host. |
| `BACKUP_RETENTION_DAYS` | Días que conserva `scripts/backup.sh` (30). |

Plantilla comentada en [`.env.example`](.env.example).

## Operación resumida

```bash
docker compose -p whatsapp-gateway logs -f api        # qué pasa
docker compose -p whatsapp-gateway restart api        # reinicio suave
bash scripts/backup.sh                                # respaldo BD + credenciales + Redis (cifrado)
bash scripts/restore.sh data/backups/<fecha>          # restauración verificada
git pull && sudo bash install.sh                      # actualizar (con Caddy)
git pull --ff-only && docker compose -p whatsapp-gateway up -d --build   # actualizar detrás de un proxy
```

Actualización desde versiones sin autenticación, restauración completa y tabla de síntomas en
[docs/OPERACION.md](docs/OPERACION.md).

## Desarrollo y pruebas

```bash
cd api
npm install
npm run build
npm test            # unitarias: guard de autenticación y validador anti-SSRF (sin red ni BD)
npm run test:e2e    # necesita Postgres y Redis: comprueba que las rutas exigen token
```

Estructura:

```
api/src/
├── database/    data-source de TypeORM y migraciones versionadas
├── user/        usuarios, login, AuthGuard global, roles
├── session/     sesiones de WhatsApp (con dueño)
├── messages/    historial y estados de envío
└── whatsapp/    Baileys, colas Bull, webhook, anti-SSRF, subida de archivos
web/             index.html + app.js + Caddyfile (TLS, CSP)
docs/            API, seguridad, operación
install.sh       instalador todo-en-uno
scripts/         backup.sh
```

## Estado y pendientes

La auditoría del 2026-10-19 (20 hallazgos) está cerrada en P0 y P1: autenticación y roles,
Baileys parcheado, registro fiel de envíos, respuesta `queued`, aislamiento de subidas,
anti-SSRF, XSS y CSP, migraciones, rate limiting, webhooks persistentes, idempotencia con
hash, cierre de sesión desde el CRUD, respaldos cifrados con restauración y CI. Queda:

1. **Multi-worker**: un proceso lleva todas las sesiones. Escalar exige asignar cada sesión
   a un proceso y enrutar sus jobs (bloqueo distribuido en Redis).
2. TypeScript estricto (`strictNullChecks`) por módulos.
3. Idempotencia en la subida multipart (hoy solo texto y URL).
4. Métricas Prometheus (hoy `/status` en JSON).
5. Decidir si la mensajería crítica pasa a la Cloud API oficial.

Hecho hasta 0.3.0: todo el P0 y P1 de la auditoría y la mayor parte del P2 (ver `CHANGELOG.md`).

## Licencia

Privado / uso interno.
