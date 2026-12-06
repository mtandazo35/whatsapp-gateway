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
  g.logger = { log: jest.fn(), warn: jest.fn() };
  g.fetchLatestWaWebVersion = jest.fn(opciones.waWeb ?? (() => undefined));
  g.fetchLatestBaileysVersion = jest.fn(
    opciones.baileys ?? (() => undefined),
  );
  return g;
}

const NUEVA = [2, 3000, 1057620564];
const VIEJA = [2, 3000, 1043857760];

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
    expect(parseWaVersion('')).toBeNull();
    expect(parseWaVersion(undefined)).toBeNull();
  });

  it('2. usa la de web.whatsapp.com aunque Baileys dé 404 (el 405 de diciembre de 2026)', async () => {
    delete process.env.WA_VERSION;
    const g = gestor({
      waWeb: async () => ({ version: NUEVA, isLatest: true }),
      baileys: async () => ({ version: VIEJA, isLatest: false }),
    });
    expect(await g.resolveWaVersion()).toEqual(NUEVA);
    // Se reusa: no vuelve a consultar.
    expect(await g.resolveWaVersion()).toEqual(NUEVA);
    expect(g.fetchLatestWaWebVersion).toHaveBeenCalledTimes(1);
    expect(g.fetchLatestBaileysVersion).not.toHaveBeenCalled();
  });

  it('3. si web.whatsapp.com falla, usa Baileys; si nada está al día, la de respaldo', async () => {
    delete process.env.WA_VERSION;
    const conBaileys = gestor({
      waWeb: async () => {
        throw new Error('sin red');
      },
      baileys: async () => ({ version: NUEVA, isLatest: true }),
    });
    expect(await conBaileys.resolveWaVersion()).toEqual(NUEVA);

    const sinNada = gestor({
      waWeb: async () => ({ version: VIEJA, isLatest: false }),
      baileys: async () => ({ version: VIEJA, isLatest: false }),
    });
    expect(await sinNada.resolveWaVersion()).toEqual(VIEJA);
    expect(sinNada.logger.warn).toHaveBeenCalled();
    expect(sinNada.waVersion.latest).toBe(false);
  });

  it('4. WA_VERSION manda sobre todo y no consulta nada', async () => {
    process.env.WA_VERSION = '2.3000.1057620564';
    const g = gestor({});
    expect(await g.resolveWaVersion()).toEqual(NUEVA);
    expect(g.fetchLatestWaWebVersion).not.toHaveBeenCalled();
  });

  it('5. el QR explica el 405 en lugar de «Ya conectado o QR aún no generado»', () => {
    expect(mensajeSinQR(405)).toMatch(/rechazó la conexión \(405/);
    expect(mensajeSinQR(undefined)).toBe(
      'Generando el código QR; espera unos segundos.',
    );
    expect(mensajeSinQR(428)).toMatch(/código 428/);
  });
});
