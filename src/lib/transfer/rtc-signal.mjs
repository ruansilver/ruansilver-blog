// Shared wire validation only. RTCPeerConnection remains responsible for SDP/ICE
// semantics; this envelope never accepts application messages or identity claims.
export const RTC_SIGNAL_MAX_BYTES = 24 * 1024;
const bytes = (value) => new TextEncoder().encode(value).byteLength;
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every((key) => keys.includes(key));

export function isMemberId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export function isRtcSignalPayload(value) {
  if (exactKeys(value, ['description']) && value.description) {
    const { description } = value;
    if (!exactKeys(description, ['type', 'sdp']) || !['offer', 'answer'].includes(description.type)
      || typeof description.sdp !== 'string' || bytes(description.sdp) > 16 * 1024) return false;
    const lines = description.sdp.split(/\r?\n/).filter(Boolean);
    // Data-only SDP, with no media sections or arbitrary JSON payload fields.
    return lines[0] === 'v=0' && lines.every((line) => /^[a-z]=[\x20-\x7e]+$/.test(line))
      && lines.filter((line) => line.startsWith('m=')).length === 1
      && lines.some((line) => /^m=application \d+ (?:UDP\/DTLS\/SCTP|DTLS\/SCTP) (?:webrtc-datachannel|5000)$/.test(line));
  }
  if (!exactKeys(value, ['candidate']) || !Object.hasOwn(value, 'candidate')) return false;
  const { candidate } = value;
  if (candidate === null) return true;
  if (!exactKeys(candidate, ['candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment'])
    || typeof candidate.candidate !== 'string' || bytes(candidate.candidate) > 2048) return false;
  if (!/^[\x20-\x7e]*$/.test(candidate.candidate)
    || (candidate.candidate !== '' && !/^candidate:\S+ [12] (?:udp|tcp) \d+ \S+ \d+ typ (?:host|srflx|prflx|relay)(?: [\x20-\x7e]*)?$/i.test(candidate.candidate))) return false;
  for (const key of ['sdpMid', 'usernameFragment']) {
    if (candidate[key] != null && (typeof candidate[key] !== 'string' || candidate[key].length > 256
      || !/^[\x21-\x7e]*$/.test(candidate[key]))) return false;
  }
  return candidate.sdpMLineIndex == null || (Number.isInteger(candidate.sdpMLineIndex)
    && candidate.sdpMLineIndex >= 0 && candidate.sdpMLineIndex <= 65535);
}

/**
 * @template {string} IdentityKey
 * @param {unknown} value
 * @param {IdentityKey} identityKey
 * @returns {(Record<IdentityKey, string> & ({description: {type: 'offer' | 'answer', sdp: string}} | {candidate: RTCIceCandidateInit | null}) & {fromRtcGeneration?: string, targetRtcGeneration?: string}) | null}
 */
export function readRtcSignal(value, identityKey) {
  if (!exactKeys(value, ['type', identityKey, 'description', 'candidate', 'fromRtcGeneration', 'targetRtcGeneration'])
    || value.type !== 'rtc-signal' || !isMemberId(value[identityKey])) return null;
  const hasGeneration = Object.hasOwn(value, 'fromRtcGeneration');
  if (hasGeneration !== Object.hasOwn(value, 'targetRtcGeneration')
    || (hasGeneration && (!isMemberId(value.fromRtcGeneration) || !isMemberId(value.targetRtcGeneration)))) return null;
  const payload = Object.fromEntries(Object.entries(value).filter(([key]) => ['description', 'candidate'].includes(key)));
  return isRtcSignalPayload(payload) ? { [identityKey]: value[identityKey], ...payload,
    ...(hasGeneration ? { fromRtcGeneration: value.fromRtcGeneration, targetRtcGeneration: value.targetRtcGeneration } : {}) } : null;
}
