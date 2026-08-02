'use strict';

const net = require('node:net');

const CALLBACK_PREFIX = 'sg:';
const CONFIRM_TTL_MS = 60 * 1000;
const INPUT_TTL_MS = 5 * 60 * 1000;
// Both hosts sweep expired rules once per minute.  Persist 14 minutes so the
// actual firewall allowance cannot exceed the user-facing 15-minute ceiling.
const TEMPORARY_ALLOW_SECONDS = 14 * 60;
const CONTROL_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{12,32}$/;
// Persisted grant IDs may predate the Telegram UI.  This is the exact grammar
// accepted by the Python, Linux and Windows control boundaries; it is kept
// separate from the shorter callback/request nonce grammar above.
const GRANT_REQUEST_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

const QUARANTINE_DIRECTIONS = Object.freeze({
  'de-to-fn': Object.freeze({
    label: 'DE→FN (Германия входит в Финляндию)',
    target: 'fn'
  }),
  'fn-to-de': Object.freeze({
    label: 'FN→DE (Финляндия входит в Германию)',
    target: 'de'
  })
});

// Independent privileged layers repeat this validation deliberately. This
// JavaScript contract rejects anything except one canonical, globally routable
// IPv4 address before the request can reach the Python control boundary.
const NON_PUBLIC_IPV4_CIDRS = Object.freeze([
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.31.196.0', 24],
  ['192.52.193.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['192.175.48.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
]);

function ipv4ToUint(parts) {
  return (
    parts[0] * 0x1000000 +
    parts[1] * 0x10000 +
    parts[2] * 0x100 +
    parts[3]
  ) >>> 0;
}

function parseCanonicalIpv4(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || !net.isIPv4(value)) return null;
  const parts = value.split('.').map(Number);
  const canonical = parts.join('.');
  if (canonical !== value) return null;
  return { canonical, parts, uint: ipv4ToUint(parts) };
}

const NON_PUBLIC_IPV4_RANGES = NON_PUBLIC_IPV4_CIDRS.map(([address, prefix]) => {
  const parsed = parseCanonicalIpv4(address);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { network: parsed.uint & mask, mask };
});

function canonicalPublicIpv4(value) {
  const parsed = parseCanonicalIpv4(value);
  if (!parsed) return '';
  for (const range of NON_PUBLIC_IPV4_RANGES) {
    if ((parsed.uint & range.mask) === range.network) return '';
  }
  return parsed.canonical;
}

function isCanonicalPublicIpv4(value) {
  return Boolean(canonicalPublicIpv4(value));
}

function isServerGuardRequestId(value) {
  return typeof value === 'string' && CONTROL_REQUEST_ID_PATTERN.test(value);
}

function isServerGuardGrantRequestId(value) {
  return typeof value === 'string' && GRANT_REQUEST_ID_PATTERN.test(value);
}

module.exports = {
  CALLBACK_PREFIX,
  CONFIRM_TTL_MS,
  INPUT_TTL_MS,
  QUARANTINE_DIRECTIONS,
  TEMPORARY_ALLOW_SECONDS,
  canonicalPublicIpv4,
  isCanonicalPublicIpv4,
  isServerGuardGrantRequestId,
  isServerGuardRequestId
};
