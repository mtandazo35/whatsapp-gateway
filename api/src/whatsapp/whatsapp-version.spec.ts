import {
  esVersionValida,
  parseWaVersion,
  WhatsappSessionManager,
} from './whatsapp-session-manager';
import { mensajeSinQR } from './whatsapp.controller';

/** Gestor sin constructor (no carga Baileys): solo lo que usa resolveWaVersion. */
function gestor(opciones: { waWeb?: () => any; baileys?: () => any }) {
  const g: any = Object.create(WhatsappSessionManager.prototype);
  g.waVersion = null;
  g.WA_VERSION_TTL_MS = 6 * 60 * 60 * 1000;
  g.WA_VERSION_RETRY_MS = 5 * 60 * 1000;
  g.WA_VERSION_TIMEOUT_MS = 8_000;
  g.logger = { log: jest.fn(), warn: jest.fn() };
  g.fetchLatestWaWebVersion = jest.fn(opciones.waWeb ?? (() => undefined));
  g.fetchLatestBaileysVersion = jest.fn(opciones.baileys ?? (() => undefined));
  return g;
}

const NUEVA = [2, 3000, 1057620564];
const VIEJA = [2, 3000, 1043857760];
/** Lo que devuelve Baileys cuando no puede consultar: no lanza, da su versión de fábrica. */
const FALLO = {
  version: VIEJA,
  isLatest: false,
  error: { message: 'Not Found' },
};

describe('versión de WhatsApp Web', () => {
  const original = process.env.WA_VERSION;
  afterEach(() => {
    if (original === undefined) delete process.env.WA_VERSION;
    else process.env.WA_VERSION = original;
  });

  it('1. valida y lee versiones', () => {
    expect(esVersionValida(NUEVA)).toBe(true);
    expect(esVersionValida([2, 3000])).toBe(false);
    expect(esVersionValida([2, 'x', 1])).toBe(false);
    expect(parseWaVersion(' 2.3000.1057620564 ')).toEqual(NUEVA);
    expect(parseWaVersion('2.3000')).toBeNull();
    expect(parseWaVersion('2.3000.1e5')).toBeNull();
    expect(parseWaVersion('2. 3000.1')).toBeNull();
    expect(parseWaVersion('')).toBeNull();
    expect(parseWaVersion(undefined)).toBeNull();
  });

  it('2. usa la de web.whatsapp.com aunque Baileys dé 404 (el 405 de diciembre de 2026)', async () => {
    delete process.env.WA_VERSION;
    const g = gestor({
      waWeb: async () => ({ version: NUEVA, isLatest: true }),
      baileys: async () => FALLO,
    });
    expect(await g.resolveWaVersion()).toEqual(NUEVA);
    // Se reusa: no vuelve a consultar.
    expect(await g.resolveWaVersion()).toEqual(NUEVA);
    expect(g.fetchLatestWaWebVersion).toHaveBeenCalledTimes(1);
    expect(g.fetchLatestBaileysVersion).not.toHaveBeenCalled();
  });

  it('3. web.whatsapp.com sin dato al día → Baileys; nada al día → respaldo y aviso con el motivo', async () => {
    delete process.env.WA_VERSION;
    const conBaileys = gestor({
      waWeb: async () => FALLO,
      baileys: async () => ({ version: NUEVA, isLatest: true }),
    });
    expect(await conBaileys.resolveWaVersion()).toEqual(NUEVA);
    expect(conBaileys.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Not Found'),
    );

    const lanza = gestor({
      waWeb: async () => {
        throw new Error('sin red');
      },
      baileys: async () => ({ version: NUEVA, isLatest: true }),
    });
    expect(await lanza.resolveWaVersion()).toEqual(NUEVA);

    const sinNada = gestor({
      waWeb: async () => FALLO,
      baileys: async () => FALLO,
    });
    expect(await sinNada.resolveWaVersion()).toEqual(VIEJA);
    expect(sinNada.waVersion.latest).toBe(false);
  });

  it('4. la caché caduca: 6 h si estaba al día, 5 min si era de respaldo', async () => {
    delete process.env.WA_VERSION;
    const g = gestor({
      waWeb: async () => ({ version: NUEVA, isLatest: true }),
    });
    await g.resolveWaVersion();
    g.waVersion.at -= 5 * 60 * 60 * 1000;
    await g.resolveWaVersion();
    expect(g.fetchLatestWaWebVersion).toHaveBeenCalledTimes(1);
    g.waVersion.at -= 2 * 60 * 60 * 1000;
    await g.resolveWaVersion();
    expect(g.fetchLatestWaWebVersion).toHaveBeenCalledTimes(2);

    const respaldo = gestor({
      waWeb: async () => FALLO,
      baileys: async () => FALLO,
    });
    await respaldo.resolveWaVersion();
    respaldo.waVersion.at -= 6 * 60 * 1000;
    await respaldo.resolveWaVersion();
    expect(respaldo.fetchLatestWaWebVersion).toHaveBeenCalledTimes(2);
  });

  it('5. varias sesiones a la vez comparten UNA consulta', async () => {
    delete process.env.WA_VERSION;
    let soltar: (v: any) => void = () => undefined;
    const g = gestor({
      waWeb: () => new Promise((r) => (soltar = r)),
    });
    const a = g.resolveWaVersion();
    const b = g.resolveWaVersion();
    soltar({ version: NUEVA, isLatest: true });
    expect(await a).toEqual(NUEVA);
    expect(await b).toEqual(NUEVA);
    expect(g.fetchLatestWaWebVersion).toHaveBeenCalledTimes(1);
  });

  it('6. WA_VERSION manda sobre todo; mal escrita se avisa y se ignora', async () => {
    process.env.WA_VERSION = '2.3000.1057620564';
    const g = gestor({});
    expect(await g.resolveWaVersion()).toEqual(NUEVA);
    expect(g.fetchLatestWaWebVersion).not.toHaveBeenCalled();

    process.env.WA_VERSION = '2.3000';
    const mal = gestor({
      waWeb: async () => ({ version: NUEVA, isLatest: true }),
    });
    expect(await mal.resolveWaVersion()).toEqual(NUEVA);
    expect(mal.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('no es válida'),
    );
  });

  it('7. el QR explica el 405 en lugar de «Ya conectado o QR aún no generado»', () => {
    expect(mensajeSinQR(405)).toMatch(/rechazó la conexión \(405/);
    expect(mensajeSinQR(undefined)).toBe(
      'Generando el código QR; espera unos segundos.',
    );
    // 515 es el reinicio normal tras escanear.
    expect(mensajeSinQR(515)).toBe(mensajeSinQR(undefined));
    expect(mensajeSinQR(428)).toMatch(/código 428/);
  });
});
