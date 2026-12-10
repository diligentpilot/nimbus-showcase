-- 020 voice profiles remember which input variables their Sarvam app defines (unit 8.7).
-- Sarvam rejects a call that names a variable the app does not define, so each profile sends only its own list.
-- NULL = send every variable (the behaviour before this change); a list = send only those that exist in the app.
ALTER TABLE voice_profiles ADD COLUMN IF NOT EXISTS input_variables jsonb;
