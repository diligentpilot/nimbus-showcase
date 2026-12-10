-- 035 (unit 18, owner): Instagram and Facebook are separate channels. The single 'social' channel of 033 is replaced by the two.
ALTER TABLE inbound_messages DROP CONSTRAINT IF EXISTS inbound_messages_channel_check;
ALTER TABLE outbound_messages DROP CONSTRAINT IF EXISTS outbound_messages_channel_check;
ALTER TABLE reply_runs DROP CONSTRAINT IF EXISTS reply_runs_channel_check;
UPDATE inbound_messages SET channel = 'instagram' WHERE channel = 'social';
UPDATE outbound_messages SET channel = 'instagram' WHERE channel = 'social';
UPDATE reply_runs SET channel = 'instagram' WHERE channel = 'social';
UPDATE events SET channel = 'instagram' WHERE channel = 'social';
ALTER TABLE inbound_messages ADD CONSTRAINT inbound_messages_channel_check CHECK (channel IN ('email', 'whatsapp', 'instagram', 'facebook'));
ALTER TABLE outbound_messages ADD CONSTRAINT outbound_messages_channel_check CHECK (channel IN ('email', 'whatsapp', 'voice', 'instagram', 'facebook'));
ALTER TABLE reply_runs ADD CONSTRAINT reply_runs_channel_check CHECK (channel IN ('email', 'whatsapp', 'instagram', 'facebook'));
-- an agent that had the single channel ticked now has both (reply settings take their channels from the agent since 026)
UPDATE agents SET channels = (channels - 'social') || '["instagram","facebook"]'::jsonb WHERE channels ? 'social';
