-- phase: expand
-- Internal receipt of Tips goals actually served in GET /api/v1/feed/public, so a goal that later stops being
-- public (page disabled, goal deleted or unsupported, creator missing/deleted/banned/merged) can be explicitly
-- withdrawn from OpenVibe.Network and reconciled when it changes outside the page. Only the goal id, its creator
-- subject (for authority checks) and the internal withdrawn flag are stored — never title/text/amounts or any
-- supporter, payment or private data.
CREATE TABLE IF NOT EXISTS tip_feed_publications (
    goal_id         text COLLATE "C" PRIMARY KEY,
    creator_subject text NOT NULL,
    withdrawn       boolean NOT NULL DEFAULT false,
    created_at      timestamptz NOT NULL DEFAULT now()
);
