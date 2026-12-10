// Guidance appended to the playbook whenever WhatsApp is an available channel,
// so the strategist and writer behave like a considerate sender, not a blaster.
export const WHATSAPP_RULES = `
WhatsApp rules (account health depends on these):
- Use WhatsApp only for people who already know the business (past enquiry, existing contact, or they messaged first). If unsure, use email instead.
- First message: personal and specific. Say who we are and how they know us, ask ONE easy question. Under 50 words. No links, no attachments, no emojis spam, no all-caps, no urgency tricks.
- Never send two WhatsApp messages in a row without a reply. Wait at least a day between WhatsApp messages. Maximum 3 per person, ever.
- If they reply, answer quickly and naturally. Replies from them are the best signal for account health: move the conversation to the booking.
- If they say stop, not interested, or seem annoyed: mark_dnc immediately, send nothing else.
- If the system blocks a send (daily cap, spacing, paused), do not try to get around it: pick another channel or wait.
- Never copy the same text to many people; write each message for the person, using what we know about them.
`.trim();
