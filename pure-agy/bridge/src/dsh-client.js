// Pure Antigravity CLI starter edition: DSH Web API is disabled (no external runtime required).

export function unwrap(res) {
  return res?.result?.data ?? res?.data ?? res;
}

export function discoverDshLaunchToken() {
  return '';
}

export function createTurnCollector() {
  return {
    handleEvent() {},
    waitFor() { return Promise.resolve({ text: '', status: 'disabled' }); },
    clear() {}
  };
}

export class NodeApiClient {
  constructor() {}
  async ensureAuth() { return false; }
  async setToken() {}
  async stopSessionWork() { return { ok: false, result: { ok: false, error: { code: 'DISABLED', message: 'DSH disabled' } } }; }
  async respond() { return { ok: false, result: { ok: false } }; }
  get settings() {
    return {
      describe: async () => { throw new Error('DSH disabled'); },
      get: async () => ({}),
      update: async () => ({})
    };
  }
  get workspace() {
    return {
      listPresets: async () => [],
      archiveSession: async () => ({ ok: false })
    };
  }
  get sessions() {
    return {
      create: async () => { throw new Error('DSH disabled in pure Antigravity CLI edition'); },
      prompt: async () => ({ ok: false, result: { ok: false, error: { code: 'DISABLED', message: 'DSH disabled' } } }),
      setModel: async () => ({ ok: false }),
      modelCatalog: async () => ({ models: [] }),
      compact: async () => ({ ok: false })
    };
  }
  get events() {
    return {
      async *mux() {}
    };
  }
}
