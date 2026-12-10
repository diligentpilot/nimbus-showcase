# Responsibility note (DRAFT)

**Status: DRAFT. Not legal advice: have a lawyer review before you rely on it.**

## Acceptance wording (version 1, shown once per business before the first launch or send)

> You decide who you message and when. You are responsible for having the right to contact these people and for following the rules that apply to you, including do-not-disturb, anyone who asks you to stop, and platform policies such as WhatsApp's. I will show warnings but I will not block you. People who reply STOP are left alone unless you turn that off, and if you do, you are responsible for it.
>
> [I understand, continue]

The app records who accepted (user id and role), when, and which wording version, in the business's settings and in the audit log. If the wording changes, the version number is raised and the card is shown once more. Only a signed-in person can accept (not an API key, not Nimbus).

## Plain-language summary

The product runs in **free sending mode** by default (for every business except the legacy `default` one). In free mode:

- Rules that used to hold messages back now only produce **warnings with real numbers** and the message goes out: cold WhatsApp or calls, numbers on the do-not-disturb registry, the contact-hours window, per-person spacing and daily/total/lifetime limits, the WhatsApp number ramp and the no-reply guard, the email inbox cap, being in more than one agent.
- A warning is recorded once per agent and rule per day (with a count) and shown on the start card ("Heads-up"), the Agent page, Activity and in Nimbus. Nimbus mentions it once and never asks a question about it.
- WhatsApp sends in a burst are spaced a few seconds apart with jitter ("Pace bursts (recommended)", on by default) so hundreds of messages are never fired in one second. Nothing is deferred by a daily cap.

What is **not** switched off:

1. **A person's own opt-out** (STOP, unsubscribe, "do not contact") is honoured by default (`honorOptOuts`, on). It is that person's decision, not the sender's. The owner or an admin can turn it off by asking Nimbus, on a decision card that says plainly: people who replied STOP will be messaged again, WhatsApp and email providers may restrict or ban your number or domain, and you are responsible. While it is off, opt-outs are still recorded and shown as a warning ("12 people have asked to stop").
2. **Technical impossibility**: no connected channel, no phone number or email on record, provider refusals (a recipient the provider rejects is never retried), and the **error-pause circuit breaker**: after repeated WhatsApp send errors in an hour, WhatsApp pauses until the owner presses **Resume** on the Integrations WhatsApp card.
3. **Limits the owner set themselves**: an agent's daily budget, its sending window and schedule, its per-person-per-day setting, and the plan's own number of steps.

The owner can switch **Sending safeguards** back on (Integrations, owner or admin, or by asking Nimbus): the earlier protective limits then apply again, rule for rule.

Not legal advice: whether you may contact a person, and under which rules (telecom do-not-disturb registries, anti-spam laws, data protection, platform terms), depends on your country and business. Have a lawyer review this note and the product behaviour before you rely on them.
