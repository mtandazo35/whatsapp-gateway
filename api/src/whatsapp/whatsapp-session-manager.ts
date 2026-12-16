import * as QR from 'qrcode';
import * as fs from 'fs-extra';
import * as path from 'path';
import NodeCache from '@cacheable/node-cache';
import * as P from 'pino';
import { Boom } from '@hapi/boom';
import { handleMessagesUpsert } from './handlers/messages-upsert.handler';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import axios from 'axios';
import { InjectRepository } from '@nestjs/typeorm';
import { Session } from 'src/session/entities/session.entity';
import { Repository } from 'typeorm';
import { WebhookService } from './webhook.service';
import { MessagesService } from 'src/messages/messages.service';
import { SentMessageStore } from './sent-message-store';

// Tipos importados dinámicamente
type WASocket = any;
type ConnectionState = any;

/** [2, 3000, 1057620564]: tres enteros positivos. */
export function esVersionValida(v: unknown): v is number[] {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((n) => Number.isInteger(n) && n > 0)
  );
}

/** "2.3000.1057620564" → [2, 3000, 1057620564]; vacío o mal formado → null. */
export function parseWaVersion(texto: string | undefined): number[] | null {
  const limpio = texto?.trim() ?? '';
  if (!/^\d+\.\d+\.\d+$/.test(limpio)) return null;
  const v = limpio.split('.').map(Number);
  return esVersionValida(v) ? v : null;
}

/**
 * Nivel del log interno de Baileys (BAILEYS_LOG_LEVEL). Por defecto 'error': con 'fatal' no se veían
 * los fallos de descifrado ni los reenvíos. 'debug'/'trace' vuelcan el tráfico: solo para diagnosticar.
 */
export function nivelLogBaileys(texto = process.env.BAILEYS_LOG_LEVEL): string {
  const nivel = texto?.trim().toLowerCase() ?? '';
  return [
    'fatal',
    'error',
    'warn',
    'info',
    'debug',
    'trace',
    'silent',
  ].includes(nivel)
    ? nivel
    : 'error';
}

/** Espera la promesa como mucho `ms`; si no llega, rechaza (fetch sin plazo puede colgar el arranque). */
function conPlazo<T>(promesa: Promise<T>, ms: number): Promise<T> {
  let temporizador: NodeJS.Timeout | undefined;
  const plazo = new Promise<never>((_, rechazar) => {
    temporizador = setTimeout(
      () => rechazar(new Error(`sin respuesta en ${ms} ms`)),
      ms,
    );
  });
  return Promise.race([promesa, plazo]).finally(() =>
    clearTimeout(temporizador),
  );
}

@Injectable()
export class WhatsappSessionManager implements OnModuleDestroy {
  private sessions = new Map<string, WASocket>();
  private qrCodes = new Map<string, string | null>();
  private connectionStates = new Map<
    string,
    'open' | 'close' | 'connecting' | 'not_started'
  >();
  private qrAttempts = new Map<string, number>();
  private sessionPromises = new Map<string, Promise<void>>();
  private reconnectAttempts = new Map<string, number>();
  private reconnectTimers = new Map<string, NodeJS.Timeout>();
  private readonly MAX_QR_RETRIES = 6;
  private readonly RECONNECT_BASE_DELAY_MS = 1_000;
  private readonly RECONNECT_MAX_DELAY_MS = 60_000;

  // Referencias a funciones de Baileys cargadas dinámicamente
  private makeWASocket: any;
  private useMultiFileAuthState: any;
  private fetchLatestBaileysVersion: any;
  private fetchLatestWaWebVersion: any;
  private makeCacheableSignalKeyStore: any;
  /** Versión de WhatsApp Web resuelta (se reusa unas horas; ver resolveWaVersion). */
  private waVersion: { version: number[]; at: number; latest: boolean } | null =
    null;
  private readonly WA_VERSION_TTL_MS = 6 * 60 * 60 * 1000;
  private readonly WA_VERSION_RETRY_MS = 5 * 60 * 1000;
  private readonly WA_VERSION_TIMEOUT_MS = 8_000;
  /** Consulta de versión en curso: las sesiones que reconectan a la vez esperan la misma. */
  private versionEnCurso?: Promise<number[]>;
  /** Código del último cierre de cada sesión (405 = WhatsApp rechaza la versión del cliente). */
  private lastCloseReason = new Map<string, number | undefined>();
  private DisconnectReason: any;
  private BufferJSON: any;
  private baileysLoaded = false;

  constructor(
    @InjectRepository(Session)
    private readonly sessionRepository: Repository<Session>,
    private readonly messageService: MessagesService,
    private readonly webhook: WebhookService,
    private readonly enviados: SentMessageStore,
  ) {
    this.loadBaileys();
  }

  private logger = new Logger(WhatsappSessionManager.name);

  /** Al apagar (SIGTERM), cancela reconexiones pendientes y cierra los sockets sin hacer logout. */
  async onModuleDestroy() {
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();

    for (const [sessionId, sock] of this.sessions.entries()) {
      try {
        sock.ev?.removeAllListeners?.('connection.update');
        sock.end?.(undefined);
      } catch (error) {
        this.logger.warn(
          `[${sessionId}] error cerrando socket: ${error?.message}`,
        );
      }
    }
    this.sessions.clear();
  }

  /**
   * Notifica al websocket externo si HOST_WEBSOCKET esta configurado.
   * Fire-and-forget: nunca arroja, asi un fallo del WS no rompe el flow de conexion.
   */
  private notifyWebsocket(path: string, body?: any) {
    const host = process.env.HOST_WEBSOCKET;
    if (!host) return;
    axios
      .post(`${host}${path}`, body, { timeout: 5000 })
      .catch((err) =>
        this.logger.warn(`websocket notify falló (${path}): ${err?.message}`),
      );
  }

  /**
   * Carga dinámica de Baileys (ESM)
   */
  private async loadBaileys() {
    const importBaileys = new Function('specifier', 'return import(specifier)');
    const baileys = await importBaileys('@whiskeysockets/baileys');

    this.makeWASocket = baileys.default;
    this.useMultiFileAuthState = baileys.useMultiFileAuthState;
    this.fetchLatestBaileysVersion = baileys.fetchLatestBaileysVersion;
    this.fetchLatestWaWebVersion = baileys.fetchLatestWaWebVersion;
    this.makeCacheableSignalKeyStore = baileys.makeCacheableSignalKeyStore;
    this.DisconnectReason = baileys.DisconnectReason;
    this.BufferJSON = baileys.BufferJSON;

    this.baileysLoaded = true;
  }

  private async ensureBaileysLoaded() {
    if (this.baileysLoaded) return;

    let attempts = 0;
    while (!this.baileysLoaded && attempts < 50) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      attempts++;
    }

    if (!this.baileysLoaded) {
      throw new Error('Timeout esperando que Baileys se cargue');
    }
  }

  /**
   * Arranque con promesa compartida: dos llamadas concurrentes esperan al mismo
   * intento. Si el intento falla ANTES de crear el socket (red caída al pedir la
   * versión, disco), la promesa se retira del mapa para que el siguiente intento
   * sea real y no vuelva a devolver el mismo rechazo.
   */
  async startSession(sessionId: string) {
    await this.ensureBaileysLoaded();

    if (this.sessionPromises.has(sessionId))
      return this.sessionPromises.get(sessionId);

    const promise = this._startSessionLogic(sessionId).catch((err) => {
      this.sessionPromises.delete(sessionId);
      throw err;
    });
    this.sessionPromises.set(sessionId, promise);

    return await promise;
  }

  async _startSessionLogic(sessionId: string) {
    if ((this.qrAttempts.get(sessionId) ?? 0) >= this.MAX_QR_RETRIES) {
      this.notifyWebsocket(`/api/enviar-notificacion/${sessionId}/qr`, {
        qrImage: 'timeout',
      });
      this.logger.warn(
        `[${sessionId}] ❌ No se iniciará sesión por límite de QR`,
      );
      this.sessionPromises.delete(sessionId);
      return;
    }

    const currentState = this.connectionStates.get(sessionId);

    if (currentState === 'open') {
      this.logger.log(`[${sessionId}] ⚠️ Sesión ya activa, no se reinicia`);
      return;
    }

    if (currentState === 'connecting')
      this.logger.log(`[${sessionId}] ⏳ Conectando... espera a que termine`);

    const authPath = path.resolve('sesiones', sessionId);
    await fs.ensureDir(authPath);

    const { state, saveCreds } = await this.useMultiFileAuthState(authPath);
    const version = await this.resolveWaVersion();

    // Dos sockets con las mismas credenciales se pisan las claves de cifrado: el destinatario
    // deja de poder descifrar y no llegan acuses. Antes de abrir uno nuevo se cierra el anterior.
    this.cerrarSocketAnterior(sessionId);

    const logger = P({ level: nivelLogBaileys() });
    const sock = this.makeWASocket({
      version,
      logger,
      auth: {
        creds: state.creds,
        keys: this.makeCacheableSignalKeyStore(state.keys, logger),
      },
      msgRetryCounterCache: new NodeCache() as any,
      generateHighQualityLinkPreview: true,
      // Contenido para contestar un «retry receipt» (el destinatario no pudo descifrar).
      getMessage: (key: any) => this.mensajeParaReenvio(sessionId, key),
    });

    sock.ev.on(
      'connection.update',
      async ({ connection, lastDisconnect, qr }: ConnectionState) => {
        try {
          // Si este socket ya fue reemplazado por otro (logout + nuevo QR), sus eventos se
          // ignoran. Si simplemente ya no está en el mapa (logout en curso), el 'close' que
          // Baileys emite de forma asíncrona sí se procesa: es el que avisa al webhook.
          const actual = this.sessions.get(sessionId);
          if (actual && actual !== sock) {
            this.logger.debug(
              `[${sessionId}] evento de un socket antiguo ignorado (${connection ?? 'qr'})`,
            );
            return;
          }

          if (qr) {
            this.lastCloseReason.delete(sessionId);
            const attempts = this.qrAttempts.get(sessionId) ?? 0;

            if (attempts >= this.MAX_QR_RETRIES) {
              this.logger.warn(
                `[${sessionId}] ❌ Límite de intentos de QR alcanzado`,
              );
              this.qrCodes.set(sessionId, null);
              this.notifyWebsocket(`/api/enviar-notificacion/${sessionId}/qr`, {
                qrImage: 'timeout',
              });

              // logout() emite 'close' con loggedOut: esa rama limpia socket, BD y credenciales.
              await sock.logout();
              return;
            }

            this.qrAttempts.set(sessionId, attempts + 1);
            const qrImage = await QR.toDataURL(qr);
            this.qrCodes.set(sessionId, qrImage);
            this.connectionStates.set(sessionId, 'connecting');

            await this.sessionRepository.update(
              { sessionId },
              { status: 'connecting' },
            );
            this.notifyWebsocket(`/api/enviar-notificacion/${sessionId}/qr`, {
              qrImage,
            });
          }

          if (connection === 'close') {
            this.sessionPromises.delete(sessionId);

            const statusCode = (lastDisconnect?.error as Boom)?.output
              ?.statusCode;
            const shouldReconnect =
              statusCode !== this.DisconnectReason.loggedOut;

            this.connectionStates.set(sessionId, 'close');
            this.lastCloseReason.set(sessionId, statusCode);
            // 405: WhatsApp rechaza la versión anunciada; la próxima conexión vuelve a consultarla.
            // Solo si la caché sigue siendo la versión que usó ESTE socket y tiene más de 1 min:
            // así un panel que pide el QR cada pocos segundos no consulta web.whatsapp.com a ese ritmo.
            if (
              statusCode === 405 &&
              this.waVersion?.version === version &&
              Date.now() - this.waVersion.at > 60_000
            )
              this.waVersion = null;

            const motivo = (lastDisconnect?.error as Error)?.message;
            this.logger.warn(
              `[${sessionId}] ❌ Desconectado. Reconnect: ${shouldReconnect} - Reason: ${statusCode}${motivo ? ` (${motivo})` : ''}`,
            );

            this.webhook.dispatch('session.close', {
              sessionId,
              statusCode,
              shouldReconnect,
            });

            if (shouldReconnect) {
              this.connectionStates.set(sessionId, 'connecting');
              await this.sessionRepository.update(
                { sessionId },
                { status: 'connecting' },
              );
              this.scheduleReconnect(sessionId);
            } else {
              this.reconnectAttempts.delete(sessionId);
              if (this.sessions.get(sessionId) === sock)
                this.sessions.delete(sessionId);
              await this.sessionRepository.update(
                { sessionId },
                { status: 'close', numberSession: '' },
              );
              // Se quita la carpeta entera: así loadAllSessions no la ve como sesión a medias.
              await fs.remove(authPath).catch(() => undefined);
            }
          }

          if (connection === 'open') {
            // ORDEN IMPORTANTE: setear estado en memoria PRIMERO para que
            // la sesion quede usable aunque BD/websocket fallen.
            this.qrCodes.set(sessionId, null);
            this.connectionStates.set(sessionId, 'open');
            this.qrAttempts.delete(sessionId);
            this.reconnectAttempts.delete(sessionId);
            this.lastCloseReason.delete(sessionId);

            const meJid = sock?.authState?.creds?.me?.id;

            if (meJid) {
              const bare = meJid.split('@')[0];
              const number = bare.includes(':') ? bare.split(':')[0] : bare;

              try {
                await this.sessionRepository.update(
                  { sessionId },
                  { status: 'open', numberSession: number },
                );
              } catch (e) {
                this.logger.warn(
                  `[${sessionId}] no se pudo actualizar BD: ${e?.message}`,
                );
              }

              this.notifyWebsocket(
                `/api/enviar-notificacion/${sessionId}/open`,
              );
              this.webhook.dispatch('session.open', { sessionId, number });
              this.logger.log(
                `[${sessionId}] ✅ Conectado - Número: ${number}`,
              );
            } else {
              this.logger.warn(
                `[${sessionId}] ⚠️ Conectado pero no se pudo obtener el número`,
              );
            }
          }
        } catch (error) {
          this.logger.error(
            `[${sessionId}] Error en connection.update:`,
            error,
          );
        }
      },
    );

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', (upsert: any) =>
      handleMessagesUpsert(sock, upsert, sessionId, this.webhook),
    );

    sock.ev.on('messages.update', (updates: any[]) =>
      this.handleMessagesUpdate(sessionId, updates),
    );

    this.sessions.set(sessionId, sock);
  }

  /**
   * Versión de WhatsApp Web que se anuncia al conectar. Con una versión vieja WhatsApp corta la
   * conexión con 405 antes de dar el QR. Orden:
   *  1. WA_VERSION del entorno ("2.3000.1057620564"), para fijarla a mano en una emergencia;
   *  2. la que publica web.whatsapp.com (fetchLatestWaWebVersion);
   *  3. fetchLatestBaileysVersion (su archivo en GitHub dio 404 en diciembre de 2026);
   *  4. la que trae Baileys de fábrica.
   * Una versión al día se reusa 6 h; la de respaldo solo 5 min, para volver a intentar pronto.
   */
  private async resolveWaVersion(): Promise<number[]> {
    const texto = process.env.WA_VERSION;
    const fija = parseWaVersion(texto);
    if (fija) return fija;
    if (texto?.trim())
      this.logger.warn(
        `WA_VERSION="${texto}" no es válida (formato 2.3000.1057620564); se ignora`,
      );

    if (this.waVersion) {
      const ttl = this.waVersion.latest
        ? this.WA_VERSION_TTL_MS
        : this.WA_VERSION_RETRY_MS;
      if (Date.now() - this.waVersion.at < ttl) return this.waVersion.version;
    }

    this.versionEnCurso ??= this.consultarWaVersion().finally(() => {
      this.versionEnCurso = undefined;
    });
    return this.versionEnCurso;
  }

  private async consultarWaVersion(): Promise<number[]> {
    const ahora = Date.now();
    let respaldo: number[] | null = null;
    for (const [nombre, consulta] of [
      [
        'web.whatsapp.com',
        () =>
          this.fetchLatestWaWebVersion?.({
            signal: AbortSignal.timeout(this.WA_VERSION_TIMEOUT_MS),
          }),
      ],
      ['Baileys', () => this.fetchLatestBaileysVersion?.()],
    ] as const) {
      try {
        const r = await conPlazo(
          Promise.resolve(consulta()),
          this.WA_VERSION_TIMEOUT_MS + 1_000,
        );
        // Baileys no lanza: devuelve { isLatest: false, error } con su versión de fábrica.
        if (!r?.isLatest && r?.error)
          this.logger.warn(
            `Versión en ${nombre} no disponible: ${r.error?.message ?? r.error}`,
          );
        if (!esVersionValida(r?.version)) continue;
        if (r.isLatest) {
          if (this.waVersion?.version.join('.') !== r.version.join('.'))
            this.logger.log(
              `Versión de WhatsApp Web ${r.version.join('.')} (${nombre})`,
            );
          this.waVersion = { version: r.version, at: ahora, latest: true };
          return r.version;
        }
        respaldo ??= r.version;
      } catch (err: any) {
        this.logger.warn(
          `No se pudo consultar la versión en ${nombre}: ${err?.message}`,
        );
      }
    }

    if (!respaldo) throw new Error('No hay versión de WhatsApp Web disponible');
    this.logger.warn(
      `Sin versión al día de WhatsApp Web; se usa ${respaldo.join('.')} (puede dar 405)`,
    );
    this.waVersion = { version: respaldo, at: ahora, latest: false };
    return respaldo;
  }

  /**
   * Cierra el socket que todavía figure para la sesión (uno caído que no se limpió, o uno vivo si
   * alguien pidió arrancar otra vez). Se quitan sus oyentes antes de cerrarlo para que su 'close'
   * no programe otra reconexión ni toque la BD.
   */
  private cerrarSocketAnterior(sessionId: string) {
    const anterior = this.sessions.get(sessionId);
    if (!anterior) return;
    this.sessions.delete(sessionId);
    try {
      anterior.ev?.removeAllListeners?.('connection.update');
      anterior.ev?.removeAllListeners?.('creds.update');
      anterior.ev?.removeAllListeners?.('messages.upsert');
      anterior.ev?.removeAllListeners?.('messages.update');
      anterior.end?.(undefined);
    } catch (error: any) {
      this.logger.warn(
        `[${sessionId}] error cerrando el socket anterior: ${error?.message}`,
      );
    }
  }

  /**
   * Guarda el contenido de un mensaje recién enviado (el WAMessage que devuelve sendMessage) para
   * poder reenviarlo si el destinatario lo pide. Nunca lanza: el mensaje ya salió.
   */
  async recordarEnviado(sessionId: string, enviado: any): Promise<void> {
    const waId = enviado?.key?.id;
    if (!waId || !enviado?.message || !this.BufferJSON) return;
    try {
      const json = JSON.stringify(enviado.message, this.BufferJSON.replacer);
      await this.enviados.guardar(sessionId, waId, json);
    } catch (error: any) {
      this.logger.warn(
        `[${sessionId}] no se pudo preparar ${waId} para reenvío: ${error?.message}`,
      );
    }
  }

  /**
   * getMessage de Baileys. Solo mensajes que envió este gateway (key.fromMe): Baileys 7.0.2 exige
   * no devolver mensajes recibidos. Primero el contenido exacto guardado en Redis; si no está
   * (enviado antes de este cambio o Redis caído), el texto guardado en la BD.
   */
  async mensajeParaReenvio(
    sessionId: string,
    key: any,
  ): Promise<Record<string, any> | undefined> {
    const waId = key?.id;
    if (!waId || !key?.fromMe) return undefined;

    const json = await this.enviados.leer(sessionId, waId);
    if (json) {
      try {
        const mensaje = JSON.parse(json, this.BufferJSON?.reviver);
        this.logger.log(`[${sessionId}] reenvío de ${waId} solicitado`);
        return mensaje;
      } catch (error: any) {
        this.logger.warn(
          `[${sessionId}] contenido guardado de ${waId} ilegible: ${error?.message}`,
        );
      }
    }

    try {
      const texto = await this.messageService.textoEnviado(sessionId, waId);
      if (texto !== null) {
        this.logger.log(
          `[${sessionId}] reenvío de ${waId} solicitado (texto de la BD)`,
        );
        return { conversation: texto };
      }
    } catch (error: any) {
      this.logger.warn(
        `[${sessionId}] no se pudo buscar ${waId} para reenvío: ${error?.message}`,
      );
    }
    this.logger.warn(
      `[${sessionId}] reenvío de ${waId} pedido pero no hay contenido`,
    );
    return undefined;
  }

  /** Código del último cierre de la sesión, si no volvió a dar QR ni a conectar desde entonces. */
  getLastCloseReason(sessionId: string): number | undefined {
    return this.lastCloseReason.get(sessionId);
  }

  private scheduleReconnect(sessionId: string) {
    const existing = this.reconnectTimers.get(sessionId);
    if (existing) clearTimeout(existing);

    const attempt = (this.reconnectAttempts.get(sessionId) ?? 0) + 1;
    this.reconnectAttempts.set(sessionId, attempt);

    const base = Math.min(
      this.RECONNECT_MAX_DELAY_MS,
      this.RECONNECT_BASE_DELAY_MS * Math.pow(2, attempt - 1),
    );
    // jitter +-20 % para que varias sesiones no reconecten a la vez
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));

    this.logger.log(`[${sessionId}] 🔁 Reintento #${attempt} en ${delay}ms`);

    const timer = setTimeout(() => {
      this.reconnectTimers.delete(sessionId);
      this.startSession(sessionId).catch((err) => {
        this.logger.warn(`[${sessionId}] reconnect falló: ${err?.message}`);
        // Sin esto la sesión quedaba en 'connecting' sin ningún intento programado.
        // Solo si sigue reconectando: tras un logout queda en 'close' y no se reintenta.
        if (this.connectionStates.get(sessionId) === 'connecting')
          this.scheduleReconnect(sessionId);
      });
    }, delay);
    this.reconnectTimers.set(sessionId, timer);
  }

  private async handleMessagesUpdate(sessionId: string, updates: any[]) {
    if (!updates?.length) return;

    for (const u of updates) {
      const waId = u?.key?.id;
      const status = u?.update?.status;
      if (!waId || status === undefined) continue;

      const statusName = this.mapStatus(status);

      this.webhook.dispatch('message.update', {
        sessionId,
        messageId: waId,
        remoteJid: u.key?.remoteJid,
        status: statusName,
      });

      try {
        // Solo avanza el estado (nunca read -> sent) y solo dentro de esta sesión.
        await this.messageService.applyAck(sessionId, waId, statusName);
      } catch (err: any) {
        this.logger.warn(
          `[${sessionId}] no se pudo actualizar status de ${waId}: ${err?.message}`,
        );
      }
    }
  }

  private mapStatus(code: number): string {
    // Baileys WAMessageStatus: 0=ERROR, 1=PENDING, 2=SERVER_ACK, 3=DELIVERY_ACK, 4=READ, 5=PLAYED
    const map: Record<number, string> = {
      0: 'error',
      1: 'pending',
      2: 'sent',
      3: 'delivered',
      4: 'read',
      5: 'played',
    };
    return map[code] ?? `unknown(${code})`;
  }

  async getQR(sessionId: string): Promise<string | null> {
    return this.qrCodes.get(sessionId) || null;
  }

  async waitForQR(sessionId: string, timeout = 10000): Promise<string | null> {
    const pollInterval = 200;
    let waited = 0;

    while (!this.qrCodes.get(sessionId) && waited < timeout) {
      await new Promise((resolve) => setTimeout(resolve, pollInterval));
      waited += pollInterval;
    }

    return this.qrCodes.get(sessionId) || null;
  }

  getSessionState(sessionId: string) {
    return this.connectionStates.get(sessionId) || 'not_started';
  }

  resetQrAttempts(sessionId: string) {
    this.qrAttempts.set(sessionId, 0);
  }

  getSocket(sessionId: string): WASocket | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * Al arrancar, levanta las sesiones que tienen credenciales en disco Y siguen
   * activas y sin borrar en la BD. Las carpetas huérfanas se dejan y se avisa.
   */
  async loadAllSessions() {
    await this.ensureBaileysLoaded();

    const basePath = path.resolve('sesiones');
    const exists = await fs.pathExists(basePath);
    if (!exists) return;

    const sessionDirs = await fs.readdir(basePath);

    for (const dir of sessionDirs) {
      const sessionPath = path.join(basePath, dir);
      const stat = await fs.stat(sessionPath);
      if (!stat.isDirectory()) continue;

      const files = await fs.readdir(sessionPath);
      if (files.length === 0) {
        this.logger.warn(
          `[${dir}] ⚠️ Carpeta vacía, se omite inicio de sesión`,
        );
        continue;
      }

      const session = await this.sessionRepository.findOne({
        where: { sessionId: dir },
      });
      if (!session) {
        this.logger.warn(
          `[${dir}] ⚠️ Hay credenciales en disco pero la sesión no existe en BD (o está borrada); no se inicia`,
        );
        continue;
      }
      if (!session.isActive) {
        this.logger.warn(`[${dir}] ⚠️ Sesión inactiva en BD; no se inicia`);
        continue;
      }

      try {
        await this.startSession(dir);
      } catch (error) {
        this.logger.error(
          `[${dir}] no se pudo iniciar al arrancar: ${error?.message}`,
        );
      }
    }
  }

  getAllStates() {
    return Array.from(this.connectionStates.entries()).map(([id, state]) => ({
      sessionId: id,
      state,
    }));
  }

  /**
   * Cierre explícito: cancela reconexiones programadas, olvida la promesa de
   * arranque y hace logout en WhatsApp. Las credenciales las borra el handler
   * de 'close' (loggedOut) o, si no hay socket, aquí mismo.
   */
  async logout(sessionId: string) {
    const timer = this.reconnectTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.reconnectTimers.delete(sessionId);
    this.reconnectAttempts.delete(sessionId);
    this.sessionPromises.delete(sessionId);

    const sock = this.sessions.get(sessionId);

    this.connectionStates.set(sessionId, 'close');
    this.qrCodes.delete(sessionId);
    this.qrAttempts.delete(sessionId);
    this.lastCloseReason.delete(sessionId);

    if (sock) {
      try {
        await sock.logout();
      } catch (e) {
        this.logger.warn(`[${sessionId}] error en logout():`, e);
      }
      this.sessions.delete(sessionId);
    }

    // Idempotente: si el handler de 'close' ya la borró, no hay nada que hacer.
    await fs.remove(path.resolve('sesiones', sessionId)).catch(() => undefined);

    try {
      await this.sessionRepository.update(
        { sessionId },
        { status: 'close', numberSession: '' },
      );
    } catch (e) {
      this.logger.warn(
        `[${sessionId}] no se pudo actualizar BD tras logout: ${e?.message}`,
      );
    }

    this.logger.log(`[${sessionId}] 🔒 Sesión cerrada`);
    return { status: 'closed' };
  }
}
