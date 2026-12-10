-- An earlier unique index on (workspace_id, lead_id) across ALL enrollments let one finished enrollment block every later agent for that
-- person, and the conflict was swallowed, so later agents launched with nobody in them. Owner direction: people are free to be in any
-- agents the owner sets up; the system informs and never obstructs. The primary key (workspace_id, agent_id, lead_id) stays, so a person
-- is in a given agent at most once; history rows (done, stopped) are kept.
DROP INDEX IF EXISTS agent_enrollments_lead_uq;
