export class NoopStateProvider {
  constructor() {
    this.name = 'noop';
  }

  async getContextSignals() {
    return { promptHints: [], priorityBoostById: {}, invocationBias: 0 };
  }

  async onBeforeSessionRotate() {
    return { flushed: true };
  }

  async onRecordsSelected() {}
}
