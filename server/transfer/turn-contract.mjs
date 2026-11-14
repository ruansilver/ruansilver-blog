import { normalizeRoomCode } from './room-code.mjs';
import { isMemberId } from '../../src/lib/transfer/rtc-signal.mjs';
import { readTranslationJson } from './translation-contract.mjs';

export const TURN_QUOTA_BYTES = 1000 * 1000 * 1000 * 1000;
export const TURN_DEFAULT_SETTINGS = Object.freeze({
  revision: 0, enabled: true, warningPercent: 80, stopPercent: 90, credentialTtlSeconds: 300,
});
export const TURN_ADMIN_PATH = '/api/transfer/admin/turn';
export const TURN_CREDENTIALS_PATH = '/api/transfer/turn/credentials';

export class TurnFailure extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export async function readTurnJson(request) {
  try { return await readTranslationJson(request, 2048); }
  catch { throw new TurnFailure(400, 'turn-input-invalid'); }
}

export function readTurnMember(value) {
  if (!value || Object.keys(value).sort().join(',') !== 'memberId,roomCode,rtcGeneration'
    || typeof value.roomCode !== 'string' || normalizeRoomCode(value.roomCode) !== value.roomCode || !isMemberId(value.memberId)
    || !isMemberId(value.rtcGeneration)) throw new TurnFailure(400, 'turn-input-invalid');
  return value;
}

export function readTurnSettings(value, current) {
  if (!value || Object.keys(value).sort().join(',') !== 'credentialTtlSeconds,enabled,revision,stopPercent,warningPercent'
    || !Number.isSafeInteger(value.revision) || typeof value.enabled !== 'boolean'
    || !Number.isInteger(value.warningPercent) || value.warningPercent < 50 || value.warningPercent > 90
    || !Number.isInteger(value.stopPercent) || value.stopPercent <= value.warningPercent || value.stopPercent > 95
    || !Number.isInteger(value.credentialTtlSeconds) || value.credentialTtlSeconds < 60 || value.credentialTtlSeconds > 600) {
    throw new TurnFailure(400, 'turn-input-invalid');
  }
  if (value.revision !== current.revision) throw new TurnFailure(409, 'turn-config-changed');
  return { ...value, revision: current.revision + 1 };
}
