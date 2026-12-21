-- phase: expand
-- Migration 0009 created tip_feed_publications with creator_subject, which retained a creator's subject after
-- account erasure (server/domain/account-data.js). The withdrawal ledger needs only the goal id — the creator
-- subject, when still needed for an identity check, is derived from the current tip_goals row — so drop the
-- column in a follow-up migration, cleaning up databases that already applied 0009 as well as fresh ones.
ALTER TABLE tip_feed_publications DROP COLUMN IF EXISTS creator_subject;
