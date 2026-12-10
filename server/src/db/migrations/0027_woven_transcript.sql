-- A woven transcript: the publisher's text on the speech recognition's timings, with the recognised words kept
-- wherever the text has none (ads, asides, the sign-off). See core/transcript/weave.ts.
ALTER TABLE transcript ADD COLUMN speech_id TEXT;   -- the 'asr' transcript it was woven with; NULL for every other transcript
ALTER TABLE transcript ADD COLUMN sections TEXT;    -- JSON: the text's sections as they fall in this transcript, when woven
