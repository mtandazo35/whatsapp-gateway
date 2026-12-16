import {
  nivelLogBaileys,
  WhatsappSessionManager,
} from './whatsapp-session-manager';
import { claveEnviado } from './sent-message-store';

/** BufferJSON mínimo como el de Baileys: los Buffer viajan como {type:'Buffer', data:base64}. */
const BufferJSON = {
  replacer: (_k: string, v: any) =>
    v?.type === 'Buffer' && Array.isArray(v?.data)
      ? { type: 'Buffer', data: Buffer.from(v.data).toString('base64') }
      : v,
  reviver: (_k: string, v: any) =>
    v?.type === 'Buffer' && typeof v?.data === 'string'
      ? Buffer.from(v.data, 'base64')
      : v,
};

/** Gestor sin constructor (no carga Baileys) con un Redis en memoria y la BD simulada. */
function gestor(
  opciones: { textoBD?: string | null; redisFalla?: boolean } = {},
) {
  const redis = new Map<string, string>();
  const g: any = Object.create(WhatsappSessionManager.prototype);
  g.BufferJSON = BufferJSON;
  g.sessions = new Map();
  g.logger = { log: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  g.enviados = {
    guardar: jest.fn(async (s: string, id: string, json: string) => {
      if (!opciones.redisFalla) redis.set(claveEnviado(s, id), json);
    }),
    leer: jest.fn(async (s: string, id: string) =>
      opciones.redisFalla ? null : (redis.get(claveEnviado(s, id)) ?? null),
    ),
  };
  g.messageService = {
    textoEnviado: jest.fn(async () => opciones.textoBD ?? null),
  };
  return { g, redis };
}

describe('reenvío de mensajes que el destinatario no pudo descifrar', () => {
  it('1. devuelve el contenido exacto guardado al enviar, Buffers incluidos', async () => {
    const { g } = gestor();
    const enviado = {
      key: { id: 'ABC', fromMe: true },
      message: {
        imageMessage: { caption: 'Factura', mediaKey: Buffer.from([1, 2, 3]) },
      },
    };
    await g.recordarEnviado('ses1', enviado);
    const m = await g.mensajeParaReenvio('ses1', { id: 'ABC', fromMe: true });
    expect(m.imageMessage.caption).toBe('Factura');
    expect(Buffer.isBuffer(m.imageMessage.mediaKey)).toBe(true);
    expect([...m.imageMessage.mediaKey]).toEqual([1, 2, 3]);
    expect(g.messageService.textoEnviado).not.toHaveBeenCalled();
  });

  it('2. nunca devuelve un mensaje recibido (key.fromMe falso)', async () => {
    const { g } = gestor({ textoBD: 'hola' });
    await g.recordarEnviado('ses1', {
      key: { id: 'ABC', fromMe: true },
      message: { conversation: 'hola' },
    });
    expect(
      await g.mensajeParaReenvio('ses1', { id: 'ABC', fromMe: false }),
    ).toBeUndefined();
    expect(await g.mensajeParaReenvio('ses1', { id: 'ABC' })).toBeUndefined();
    expect(g.enviados.leer).not.toHaveBeenCalled();
  });

  it('3. lo guardado por una sesión no lo sirve otra sesión', async () => {
    const { g } = gestor();
    await g.recordarEnviado('ses1', {
      key: { id: 'ABC', fromMe: true },
      message: { conversation: 'hola' },
    });
    expect(
      await g.mensajeParaReenvio('ses2', { id: 'ABC', fromMe: true }),
    ).toBeUndefined();
  });

  it('4. sin Redis cae al texto de la BD (mensajes enviados antes del cambio)', async () => {
    const { g } = gestor({ textoBD: 'Su saldo es $20.75', redisFalla: true });
    const m = await g.mensajeParaReenvio('ses1', { id: 'VIEJO', fromMe: true });
    expect(m).toEqual({ conversation: 'Su saldo es $20.75' });
    expect(g.messageService.textoEnviado).toHaveBeenCalledWith('ses1', 'VIEJO');
  });

  it('5. sin contenido en ningún lado devuelve undefined y lo avisa', async () => {
    const { g } = gestor({ textoBD: null });
    expect(
      await g.mensajeParaReenvio('ses1', { id: 'NADA', fromMe: true }),
    ).toBeUndefined();
    expect(g.logger.warn).toHaveBeenCalled();
  });

  it('6. un fallo de la BD no rompe el getMessage', async () => {
    const { g } = gestor();
    g.messageService.textoEnviado = jest.fn(async () => {
      throw new Error('BD caída');
    });
    expect(
      await g.mensajeParaReenvio('ses1', { id: 'X', fromMe: true }),
    ).toBeUndefined();
  });

  it('7. recordarEnviado ignora envíos sin id o sin contenido', async () => {
    const { g } = gestor();
    await g.recordarEnviado('ses1', undefined);
    await g.recordarEnviado('ses1', {
      key: {},
      message: { conversation: 'x' },
    });
    await g.recordarEnviado('ses1', { key: { id: 'A' } });
    expect(g.enviados.guardar).not.toHaveBeenCalled();
  });
});

describe('un solo socket por sesión', () => {
  it('8. cerrarSocketAnterior quita los oyentes, cierra y saca del mapa', () => {
    const { g } = gestor();
    const viejo = {
      ev: { removeAllListeners: jest.fn() },
      end: jest.fn(),
    };
    g.sessions.set('ses1', viejo);
    g.cerrarSocketAnterior('ses1');
    expect(g.sessions.has('ses1')).toBe(false);
    expect(viejo.ev.removeAllListeners).toHaveBeenCalledWith(
      'connection.update',
    );
    expect(viejo.ev.removeAllListeners).toHaveBeenCalledWith('creds.update');
    expect(viejo.end).toHaveBeenCalled();
  });

  it('9. sin socket anterior no hace nada y un end() que lanza no rompe', () => {
    const { g } = gestor();
    expect(() => g.cerrarSocketAnterior('nada')).not.toThrow();
    g.sessions.set('ses1', {
      ev: { removeAllListeners: jest.fn() },
      end: () => {
        throw new Error('ya cerrado');
      },
    });
    expect(() => g.cerrarSocketAnterior('ses1')).not.toThrow();
    expect(g.sessions.has('ses1')).toBe(false);
  });
});

describe('nivel del log de Baileys', () => {
  it('10. por defecto error; acepta niveles válidos; ignora basura', () => {
    expect(nivelLogBaileys(undefined)).toBe('error');
    expect(nivelLogBaileys('WARN')).toBe('warn');
    expect(nivelLogBaileys(' debug ')).toBe('debug');
    expect(nivelLogBaileys('todo')).toBe('error');
  });
});
