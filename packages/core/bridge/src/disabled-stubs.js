// Disabled no-op stubs for optional heavy modules pruned from TealBridge Open-Starter
// (voice/singing, draw/video, pokemon game, fish world, xingyuan, DSH ledgers).

export const DEFAULT_TTS_CONFIG = { enabled: false, engine: 'disabled' };
export const PRESET_VOICES = [];
export const ttsLastUsedAt = 0;
export function setTtsLogger() {}
export async function synthesizeSpeech() { throw new Error('语音合成模组未安装'); }
export async function singSong() { throw new Error('唱歌模组未安装'); }

export function startPokemonHeartbeat() {}
export function readPokemonGameSummary() { return ''; }
export function readPokemonGameBrief() { return ''; }
export function readOwnerGameNotesBlock() { return ''; }
export function appendOwnerGameNote() {}
export function isPokemonSessionActive() { return false; }
export function isPokemonGameOpen() { return false; }
export function nudgePokemonHeartbeat() {}
export function startPokemonLiveServer() { return { close() {} }; }

export class GeminiVisionClient {
  constructor() { this.enabled = false; this.apiKey = ''; }
  getStatus() {
    const isDsh = Boolean(process.env.TEALBRIDGE_EDITION === 'dsh');
    return {
      enabled: false,
      ready: Boolean(this.analyzeImageViaCli),
      provider: isDsh ? 'workbuddy' : 'antigravity-cli',
      model: isDsh ? 'deepseek-v4.1-flash' : 'gemini-4-hydrogen-low',
      note: isDsh ? 'DSH 原生多模态看图' : 'Antigravity CLI 原生多模态看图',
    };
  }
  async generateText() { return null; }
  async summarizeUrl() { throw new Error('外部链接解析未启用'); }
}

export class JimengService {
  constructor() { this.enabled = false; }
  getStatus() { return { enabled: false }; }
  updateConfig() {}
}

export class LocalDrawService {
  constructor() { this.enabled = false; }
  getStatus() { return { enabled: false }; }
  updateConfig() {}
}

export class FlowService {
  constructor() { this.enabled = false; }
  getStatus() { return { enabled: false }; }
  updateConfig() {}
}

export async function enhanceDrawPromptDetailed() { return null; }
export function detectExternalCharacter() { return null; }
export function getCharacterLora() { return null; }
export async function fetchCharacterArt() { return null; }

export function createXingyuanStore() {
  return {
    list() { return []; },
    pending() { return []; },
    summary() { return { enabled: false, count: 0 }; }
  };
}
export function registerXingyuanRoutes() {}

export function isXiaohongshuUrl() { return false; }
export async function fetchXhsNote() { return null; }
export function extractDouyinUrl() { return ''; }
export function isDouyinUrl() { return false; }
export async function fetchDouyinContent() { return null; }
export function isBilibiliUrl() { return false; }
export async function fetchBilibiliContent() { return null; }
export async function fetchBilibiliStreamInfo() { return null; }
export function formatBilibiliForModel() { return ''; }
export async function extractVisionPack() { return null; }
export const DEFAULT_FRAME_COUNT = 0;

export function createCreditLedger() {
  return {
    getSummary: () => ({ ok: true, enabled: false, accounts: [] }),
    summary: () => ({ ok: true, enabled: false, days: 7, total: 0, accounts: [] }),
    refresh: () => {},
  };
}
export function createOpenCodeGoLedger() {
  return {
    getSummary: () => ({ ok: true, enabled: false, models: [] }),
    summary: async () => ({ ok: true, enabled: false, models: [] }),
  };
}
export function readOwnerTips() { return []; }
export function createVramIdle() {
  return { touch() {}, noteOnline() {}, start() {}, stop() {}, snapshot: () => ({}) };
}
export async function getCreditOverview() { return { enabled: false, accounts: [] }; }
export async function getModelListWithRates() { return []; }
export class RoomService {
  constructor() { this.enabled = false; }
  async init() {}
  getState() { return { enabled: false, messages: [] }; }
  handleCommand() { return null; }
}
export function createFishWorldClient() {
  return { enabled: false, isConnected: () => false, sendSing() {}, sendChat() {}, dispose() {} };
}
export function startDecorSnapshot() {}
