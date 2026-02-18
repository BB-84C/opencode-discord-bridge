class ChannelStateStore {
  constructor() {
    this.channels = new Map();
  }

  get(channelId) {
    if (!this.channels.has(channelId)) {
      this.channels.set(channelId, {
        selectedSessionId: "",
        lastListedSessionIds: [],
        watchEnabled: false,
        channelMode: "legacy",
        lastCommandAt: 0,
        sessionStatusBySession: {},
        lastDeliveredStopMessageIdBySession: {},
        askStreamUntilBySession: {}
      });
    }
    return this.channels.get(channelId);
  }

  entries() {
    return this.channels.entries();
  }
}

module.exports = {
  ChannelStateStore
};
