import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';

/** Cuánto se guarda el contenido de un mensaje enviado para poder reenviarlo. */
export const ENVIADO_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Clave en Redis del mensaje `waId` enviado por la sesión `sessionId`. */
export function claveEnviado(sessionId: string, waId: string): string {
  return `wa:enviado:${sessionId}:${waId}`;
}

/**
 * Contenido de los mensajes que envió ESTE gateway, para contestar los «retry receipt».
 *
 * Cuando el teléfono del destinatario no puede descifrar un mensaje pide que se le reenvíe.
 * Baileys lo vuelve a cifrar con el contenido que le devuelve `getMessage`; si no hay contenido,
 * el destinatario se queda con «Esperando el mensaje» y nunca llega el acuse de entrega.
 * Se guarda en Redis (y no en memoria) para que sobreviva a reconexiones y reinicios.
 */
@Injectable()
export class SentMessageStore implements OnModuleDestroy {
  private readonly logger = new Logger(SentMessageStore.name);
  private readonly redis = new Redis({
    host: process.env.REDIS_HOST ?? 'localhost',
    port: +(process.env.REDIS_PORT ?? 6379),
    lazyConnect: true,
    maxRetriesPerRequest: 2,
  });

  async onModuleDestroy() {
    try {
      await this.redis.quit();
    } catch {
      /* noop */
    }
  }

  /** Nunca lanza: si Redis falla, el envío ya salió y solo se pierde la posibilidad de reenviarlo. */
  async guardar(sessionId: string, waId: string, json: string): Promise<void> {
    try {
      await this.redis.set(
        claveEnviado(sessionId, waId),
        json,
        'EX',
        ENVIADO_TTL_SECONDS,
      );
    } catch (err: any) {
      this.logger.warn(
        `[${sessionId}] no se pudo guardar ${waId} para reenvío: ${err?.message}`,
      );
    }
  }

  /** null si no está o si Redis no responde. */
  async leer(sessionId: string, waId: string): Promise<string | null> {
    try {
      return await this.redis.get(claveEnviado(sessionId, waId));
    } catch (err: any) {
      this.logger.warn(
        `[${sessionId}] no se pudo leer ${waId} para reenvío: ${err?.message}`,
      );
      return null;
    }
  }
}
