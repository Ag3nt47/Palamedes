const { randomUUID } = require('node:crypto');

const manifest = require('./aurelia-provider-manifest.json');

const MAX_REQUEST_BYTES = manifest.transport.max_request_bytes;
const STATUS_CAPABILITY = 'project.status.read';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLIENT_ID = /^[a-z][a-z0-9-]{1,63}$/;
const INSTANCE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const RFC3339_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[t ](\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)(?:z|([+-])(\d{2})(?::?(\d{2}))?)$/i;
const DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

class InvalidProviderRequest extends Error {}

function plainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function exactKeys(value, expected) {
  return plainObject(value) && Object.keys(value).sort().join('\n') === [...expected].sort().join('\n');
}

function validEndpoint(value) {
  return exactKeys(value, ['client_id', 'instance_id'])
    && CLIENT_ID.test(value.client_id)
    && INSTANCE_ID.test(value.instance_id);
}

function validDate(value) {
  if (typeof value !== 'string') return false;
  const match = RFC3339_DATE_TIME.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const lastDay = month === 2 && leapYear ? 29 : DAYS[month];
  if (month < 1 || month > 12 || day < 1 || day > lastDay) return false;

  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetSign = match[7] === '-' ? -1 : 1;
  const offsetHour = Number(match[8] || 0);
  const offsetMinute = Number(match[9] || 0);
  if (offsetHour > 23 || offsetMinute > 59) return false;
  if (hour <= 23 && minute <= 59 && second < 60) return true;

  // RFC 3339 permits a leap second only at the end of a UTC day.
  const utcMinute = minute - offsetMinute * offsetSign;
  const utcHour = hour - offsetHour * offsetSign - (utcMinute < 0 ? 1 : 0);
  return (utcHour === 23 || utcHour === -1)
    && (utcMinute === 59 || utcMinute === -1)
    && second < 61;
}

function validateEnvelopeIdentity(request) {
  if (!plainObject(request)) throw new InvalidProviderRequest('The provider request must be one JSON object.');
  if (!UUID.test(request.message_id || '') || !UUID.test(request.correlation_id || '')) {
    throw new InvalidProviderRequest('The provider request needs valid message and correlation identifiers.');
  }
  if (!validEndpoint(request.source) || !validEndpoint(request.destination)) {
    throw new InvalidProviderRequest('The provider request needs valid source and destination endpoints.');
  }
}

function responseEnvelope(request, messageType, payload, { version, now, uuid }) {
  const sentAt = new Date(now);
  const expiresAt = new Date(sentAt.getTime() + 30_000);
  return {
    wire_version: '1.0',
    message_id: uuid(),
    message_type: messageType,
    correlation_id: request.correlation_id,
    causation_id: request.message_id,
    source: {
      client_id: 'palamedes',
      instance_id: `provider-process-${process.pid}`,
    },
    destination: request.source,
    sent_at: sentAt.toISOString(),
    expires_at: expiresAt.toISOString(),
    idempotency_key: `provider-status:${request.message_id}`,
    payload: { provider_id: 'palamedes', provider_version: version, ...payload },
  };
}

function errorResponse(request, code, detail, options) {
  return responseEnvelope(request, 'aurelia.provider.error', { code, detail }, options);
}

function handleRequest(request, options = {}) {
  validateEnvelopeIdentity(request);
  const version = String(options.version || 'unknown');
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const uuid = options.randomUUID || randomUUID;
  const responseOptions = { version, now, uuid };
  const rootKeys = [
    'wire_version', 'message_id', 'message_type', 'correlation_id', 'source',
    'destination', 'sent_at', 'expires_at', 'idempotency_key', 'payload',
  ];

  if (!exactKeys(request, rootKeys)
      || !validDate(request.sent_at)
      || !validDate(request.expires_at)
      || !IDEMPOTENCY_KEY.test(request.idempotency_key || '')
      || !plainObject(request.payload)) {
    return errorResponse(request, 'invalid_request', 'The provider request does not match the strict v1 envelope.', responseOptions);
  }
  if (request.wire_version !== '1.0') {
    return errorResponse(request, 'unsupported_version', 'Palamedes supports Wire Bus version 1.0.', responseOptions);
  }
  if (request.message_type !== 'aurelia.provider.request') {
    return errorResponse(request, 'invalid_request', 'The provider accepts only aurelia.provider.request.', responseOptions);
  }
  if (request.destination.client_id !== 'palamedes') {
    return errorResponse(request, 'wrong_destination', 'The request is not addressed to Palamedes.', responseOptions);
  }

  const sentAt = Date.parse(request.sent_at);
  const expiresAt = Date.parse(request.expires_at);
  const lifetime = expiresAt - sentAt;
  if (lifetime <= 0 || lifetime > 120_000 || sentAt > now.getTime() + 5_000 || expiresAt <= now.getTime()) {
    return errorResponse(request, 'expired_request', 'The provider request is expired or outside the 120-second lifetime.', responseOptions);
  }

  if (!exactKeys(request.payload, ['capability', 'scopes'])
      || typeof request.payload.capability !== 'string'
      || !Array.isArray(request.payload.scopes)
      || request.payload.scopes.some(scope => typeof scope !== 'string')) {
    return errorResponse(request, 'invalid_request', 'The payload must contain only capability and scopes.', responseOptions);
  }
  if (request.payload.capability !== STATUS_CAPABILITY) {
    return errorResponse(request, 'unsupported_capability', 'Palamedes exposes only project.status.read.', responseOptions);
  }
  if (request.payload.scopes.length !== 1 || request.payload.scopes[0] !== STATUS_CAPABILITY) {
    return errorResponse(request, 'scope_denied', 'The status capability requires exactly the project.status.read scope.', responseOptions);
  }

  return responseEnvelope(request, 'aurelia.provider.status.result', {
    capability: STATUS_CAPABILITY,
    scopes: [STATUS_CAPABILITY],
    status: 'available',
    health_source: 'palamedes.provider-process',
    observed_at: now.toISOString(),
    standalone_mode: 'independent',
  }, responseOptions);
}

async function readRequest(input) {
  input.setEncoding('utf8');
  let body = '';
  for await (const chunk of input) {
    body += chunk;
    if (Buffer.byteLength(body, 'utf8') > MAX_REQUEST_BYTES) {
      throw new InvalidProviderRequest(`The provider request exceeds ${MAX_REQUEST_BYTES} bytes.`);
    }
  }
  if (!body.trim()) throw new InvalidProviderRequest('The provider request is empty.');
  try {
    return JSON.parse(body);
  } catch {
    throw new InvalidProviderRequest('The provider request is not valid JSON.');
  }
}

function write(stream, text) {
  return new Promise((resolve, reject) => stream.write(text, error => error ? reject(error) : resolve()));
}

async function runStdio({ version, input = process.stdin, output = process.stdout, error = process.stderr } = {}) {
  try {
    const request = await readRequest(input);
    const response = handleRequest(request, { version });
    await write(output, `${JSON.stringify(response)}\n`);
    return 0;
  } catch (failure) {
    const detail = failure instanceof InvalidProviderRequest ? failure.message : 'The provider request failed.';
    await write(error, `Palamedes provider refused the request: ${detail}\n`);
    return 2;
  }
}

module.exports = {
  InvalidProviderRequest,
  MAX_REQUEST_BYTES,
  STATUS_CAPABILITY,
  handleRequest,
  manifest,
  runStdio,
};

if (require.main === module) {
  runStdio({ version: 'unknown' })
    .then(code => { process.exitCode = code; })
    .catch(() => { process.exitCode = 2; });
}
