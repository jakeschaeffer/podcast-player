-- The owner's own ad breaks for a recording, made on the web app's Ads screen (server/src/services/adLabels.ts).
-- Unlike ad_detection, which is a cache of the detector's guess, this is ground truth: the player serves these breaks
-- in place of the detector's, and the detector is scored against the reviewed ones. One row per asset.
CREATE TABLE ad_label (
  audio_asset_id TEXT PRIMARY KEY REFERENCES audio_asset(id),
  breaks         TEXT NOT NULL,             -- JSON [{"start_ms","end_ms"}], oldest first, never overlapping
  reviewed       INTEGER NOT NULL DEFAULT 0, -- 1 once the owner says these are all of the recording's ads
  detector       TEXT,                      -- AD_DETECTOR_VERSION whose suggestions the owner started from
  suggested      TEXT NOT NULL DEFAULT '[]', -- JSON: what that detector offered, kept for comparison
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
