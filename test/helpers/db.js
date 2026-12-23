'use strict';
/**
 * A migrated database for one test run: the SDK's createTestDb (openvibe-sdk/testing).
 *
 *   store 'pglite' (the default): real PostgreSQL in-process. The first test file migrates and saves the result; every
 *     later one loads that snapshot, so a file no longer runs every migration again.
 *   store 'pg' (TIPS_TEST_STORE=pg for every file): the production-shaped containers (openvibe-sdk scripts/test-services.sh up),
 *     with roles and a schema of the run's own.
 */
const { createTestDb, createTestValkey, pgAvailable, valkeyAvailable } = require('openvibe-sdk/testing');
const { MIGRATIONS } = require('../../server/db');

const testDb = ({ store = process.env.TIPS_TEST_STORE || 'pglite', max = 4 } = {}) =>
    createTestDb({ migrations: MIGRATIONS, service: 'tips', store, max });

/** The containers' Valkey under a prefix no other run uses, or null without it. */
const testValkey = () => createTestValkey({ prefix: 'tips' });

module.exports = { testDb, testValkey, pgAvailable, valkeyAvailable };
