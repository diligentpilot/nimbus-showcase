-- 030 (unit 16): someone who says on a mission call that they are not interested gets nothing more; the sequence records why.
ALTER TABLE agent_enrollments DROP CONSTRAINT IF EXISTS agent_enrollments_stop_reason_check;
ALTER TABLE agent_enrollments ADD CONSTRAINT agent_enrollments_stop_reason_check CHECK (stop_reason IN ('booked', 'opted_out', 'replied', 'manual', 'budget', 'declined'));

-- A call is sent once, like a message: the outbox records it before the provider is asked.
ALTER TABLE outbound_messages DROP CONSTRAINT IF EXISTS outbound_messages_channel_check;
ALTER TABLE outbound_messages ADD CONSTRAINT outbound_messages_channel_check CHECK (channel IN ('email', 'whatsapp', 'voice'));
