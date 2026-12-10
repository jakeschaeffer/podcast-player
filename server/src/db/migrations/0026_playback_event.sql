-- Every playback report a device sends, kept (playback_state holds only the latest per device and recording). The
-- listening sessions the owner reviews are read from these rows (server/src/core/playback/sessions.ts): when each
-- stretch of listening to an episode started and ended, and from where to where. A report the seq guard ignored is
-- kept too (accepted = 0): it still says where that device was. A replayed report is the same row and changes nothing.
CREATE TABLE playback_event (
  device_id      TEXT NOT NULL REFERENCES device(id),
  audio_asset_id TEXT NOT NULL REFERENCES audio_asset(id),
  seq            INTEGER NOT NULL,
  position_ms    INTEGER NOT NULL,
  speed          REAL NOT NULL,
  playing        INTEGER NOT NULL,
  finished       INTEGER NOT NULL,
  observed_at    INTEGER,                   -- the device's clock, capped at receipt; null from a client that sends none
  received_at    INTEGER NOT NULL,
  accepted       INTEGER NOT NULL,
  PRIMARY KEY (device_id, audio_asset_id, seq)
);
CREATE INDEX playback_event_time ON playback_event(COALESCE(observed_at, received_at));
