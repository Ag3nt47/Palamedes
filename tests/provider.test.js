import assert from 'node:assert/strict';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const require = createRequire(import.meta.url);
const {
  MAX_REQUEST_BYTES,
  STATUS_CAPABILITY,
  handleRequest,
  manifest,
} = require('../desktop/aurelia-provider.cjs');
const packageJson = require('../package.json');

const NOW = new Date('2026-12-16T18:00:00.000Z');
const RESPONSE_ID = '99999999-9999-4999-8999-999999999999';
const ajv = new Ajv2020({ strict: true });
addFormats(ajv);
const validateRequestSchema = ajv.compile(JSON.parse(readFileSync(new URL('../desktop/aurelia-provider-request.schema.json', import.meta.url), 'utf8')));
const validateResponseSchema = ajv.compile(JSON.parse(readFileSync(new URL('../desktop/aurelia-provider-response.schema.json', import.meta.url), 'utf8')));

function request(overrides = {}) {
  return {
    wire_version: '1.0',
    message_id: '11111111-1111-4111-8111-111111111111',
    message_type: 'aurelia.provider.request',
    correlation_id: '22222222-2222-4222-8222-222222222222',
    source: { client_id: 'aurelia-hud', instance_id: 'windows-primary' },
    destination: { client_id: 'palamedes', instance_id: 'installed' },
    sent_at: '2026-12-16T17:59:30.000Z',
    expires_at: '2026-12-16T18:00:30.000Z',
    idempotency_key: 'provider-status:sample-1',
    payload: { capability: STATUS_CAPABILITY, scopes: [STATUS_CAPABILITY] },
    ...overrides,
  };
}

function handle(value) {
  return handleRequest(value, {
    version: packageJson.version,
    now: NOW,
    randomUUID: () => RESPONSE_ID,
  });
}

test('manifest exposes one read-only, no-network provider capability', () => {
  assert.deepEqual(manifest.wire_versions, ['1.0']);
  assert.equal(manifest.transport.one_request_per_process, true);
  assert.equal(manifest.transport.max_request_bytes, MAX_REQUEST_BYTES);
  assert.deepEqual(manifest.capabilities.map(capability => capability.id), [STATUS_CAPABILITY]);
  assert.equal(manifest.capabilities[0].side_effects, 'none');
  assert.deepEqual(manifest.permissions.os_permissions, []);
  assert.equal(manifest.permissions.screen_or_window_access, false);
  assert.equal(manifest.permissions.workspace_access, false);
  assert.equal(manifest.permissions.network_access, false);
  assert.equal(manifest.permissions.execution_authority, false);
  for (const schema of [manifest.capabilities[0].input_schema, manifest.capabilities[0].output_schema]) {
    assert.equal(existsSync(new URL(`../desktop/${schema}`, import.meta.url)), true, schema);
  }
});

test('status result is correlated, short-lived, and reports the installed version', () => {
  const statusRequest = request();
  assert.equal(validateRequestSchema(statusRequest), true, JSON.stringify(validateRequestSchema.errors));
  const response = handle(statusRequest);
  assert.equal(validateResponseSchema(response), true, JSON.stringify(validateResponseSchema.errors));
  assert.equal(response.message_id, RESPONSE_ID);
  assert.equal(response.message_type, 'aurelia.provider.status.result');
  assert.equal(response.correlation_id, request().correlation_id);
  assert.equal(response.causation_id, request().message_id);
  assert.deepEqual(response.destination, request().source);
  assert.equal(response.payload.provider_id, 'palamedes');
  assert.equal(response.payload.provider_version, packageJson.version);
  assert.equal(response.payload.capability, STATUS_CAPABILITY);
  assert.equal(response.payload.health_source, 'palamedes.provider-process');
  assert.equal(response.payload.standalone_mode, 'independent');
  assert.equal(Date.parse(response.expires_at) - Date.parse(response.sent_at), 30_000);
  assert.doesNotMatch(JSON.stringify(response), /token|credential|screen|workspace/i);
});

test('unknown capability and widened scopes are refused', () => {
  const unknown = handle(request({ payload: { capability: 'calculation.execute', scopes: ['calculation.execute'] } }));
  assert.equal(validateResponseSchema(unknown), true, JSON.stringify(validateResponseSchema.errors));
  assert.equal(unknown.message_type, 'aurelia.provider.error');
  assert.equal(unknown.payload.code, 'unsupported_capability');

  const widened = handle(request({ payload: { capability: STATUS_CAPABILITY, scopes: [STATUS_CAPABILITY, 'READ_WINDOW'] } }));
  assert.equal(widened.payload.code, 'scope_denied');
});

test('expired, wrong-destination, and unsupported-version requests are refused', () => {
  const expired = handle(request({ sent_at: '2026-12-16T17:57:00.000Z', expires_at: '2026-12-16T17:58:00.000Z' }));
  assert.equal(expired.payload.code, 'expired_request');

  const wrongDestination = handle(request({ destination: { client_id: 'consilium', instance_id: 'primary' } }));
  assert.equal(wrongDestination.payload.code, 'wrong_destination');

  const unsupported = handle(request({ wire_version: '2.0' }));
  assert.equal(unsupported.payload.code, 'unsupported_version');
});

test('strict envelopes reject unknown fields, invalid identities, and non-RFC3339 dates', () => {
  const extra = handle(request({ unexpected: true }));
  assert.equal(extra.payload.code, 'invalid_request');
  assert.throws(() => handle(request({ message_id: 'not-a-uuid' })), /valid message and correlation identifiers/);

  const looseDates = request({
    sent_at: 'December 16, 2026 17:59:30 UTC',
    expires_at: 'December 16, 2026 18:00:30 UTC',
  });
  assert.equal(validateRequestSchema(looseDates), false, 'the fixture must remain outside the request schema');
  assert.equal(handle(looseDates).payload.code, 'invalid_request');
});

test('stdio companion returns one result without launching the desktop', () => {
  const now = Date.now();
  const liveRequest = request({
    sent_at: new Date(now - 1000).toISOString(),
    expires_at: new Date(now + 30_000).toISOString(),
  });
  const child = spawnSync(process.execPath, ['desktop/aurelia-provider.cjs'], {
    cwd: new URL('..', import.meta.url),
    input: JSON.stringify(liveRequest),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  const response = JSON.parse(child.stdout);
  assert.equal(response.message_type, 'aurelia.provider.status.result');
  assert.equal(response.payload.provider_version, 'unknown', 'direct Node execution has no installed-app version');
});
