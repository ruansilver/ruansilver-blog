import assert from 'node:assert/strict';

// Uses the launcher's real signed JWT -> Pages -> independent DO connection.
// Tokens stay in local variables and are never copied into the report.
export async function verifyRoomResume({ base, signed, connect, frame, send, join, leave, createRoom, check, report }) {
  const credential = await signed({ sub: 'resume-owner' });
  const otherCredential = await signed({ sub: 'resume-other' });
  const created = await createRoom(base, credential);
  assert.equal(created.status, 201);
  const code = created.body.roomCode;
  const members = [];
  const pending = async (token = credential, roomCode = code) => {
    const result = await connect(base, token, roomCode);
    assert.equal(result.status, 101);
    assert.equal(result.message.type, 'join-required');
    return result.socket;
  };
  const resume = async (socket, resumeToken, rebuildRtc = false) => {
    send(socket, { type: 'resume', resumeToken, ...(rebuildRtc ? { rebuildRtc: true } : {}) });
    return frame(socket, 'resume-accepted');
  };
  let current, accepted, oldToken;
  try {
    await check('resume credential is first-packet only; six reserved positions retain original identity and nickname', async () => {
      for (let index = 0; index < 6; index++) members.push(await join(base, credential, code));
      const original = members[0];
      assert.ok(typeof original.accepted.resumeToken === 'string' && original.accepted.resumeToken.length >= 43);
      send(original.socket, { type: 'rename', displayName: '续接成员' });
      await frame(original.socket, 'peer-list', item => item.members.some(member => member.memberId === original.accepted.memberId && member.displayName === '续接成员'));
      current = await pending();
      accepted = await resume(current, original.accepted.resumeToken);
      assert.equal(accepted.memberId, original.accepted.memberId);
      assert.equal(accepted.members.length, 6);
      assert.equal(accepted.members.find(member => member.memberId === accepted.memberId).displayName, '续接成员');
      assert.ok(accepted.resumeToken !== original.accepted.resumeToken);
      assert.ok(accepted.authorizationExpiresAtMs > Date.now());
      assert.equal(accepted.members.find(member => member.memberId === accepted.memberId).rtcGeneration,
        original.accepted.members.find(member => member.memberId === accepted.memberId).rtcGeneration);
      members[0] = { socket: current, accepted };
      oldToken = original.accepted.resumeToken;
    });
    await check('replayed and cross-subject tokens cannot take over or release the current member', async () => {
      const replay = await pending();
      send(replay, { type: 'resume', resumeToken: oldToken });
      await frame(replay, 'resume-rejected');
      const other = await pending(otherCredential);
      send(other, { type: 'resume', resumeToken: accepted.resumeToken });
      await frame(other, 'resume-rejected');
      send(current, { type: 'ping' });
      await frame(current, 'pong');
      const seventh = await pending();
      send(seventh, { type: 'join' });
      assert.equal((await frame(seventh, 'error')).error, 'room-full');
    });
    await check('same-subject cross-room token rejected while both original rooms remain usable', async () => {
      const otherRoom = await createRoom(base, credential);
      assert.equal(otherRoom.status, 201);
      const anchor = await join(base, credential, otherRoom.body.roomCode);
      try {
        const wrongRoom = await pending(credential, otherRoom.body.roomCode);
        send(wrongRoom, { type: 'resume', resumeToken: accepted.resumeToken });
        await frame(wrongRoom, 'resume-rejected');
        send(current, { type: 'ping' });
        await frame(current, 'pong');
        send(anchor.socket, { type: 'ping' });
        await frame(anchor.socket, 'pong');
      } finally { await leave(anchor.socket); }
    });
    await check('unexpected transport close keeps the sixth position; fresh handshake recovers it without a seventh member', async () => {
      const closed = new Promise(resolve => current.once('close', resolve));
      current.close(4000, 'resume-test-disconnect');
      await closed;
      const seventh = await pending();
      send(seventh, { type: 'join' });
      assert.equal((await frame(seventh, 'error')).error, 'room-full');
      const next = await pending();
      const recovered = await resume(next, accepted.resumeToken);
      assert.equal(recovered.memberId, accepted.memberId);
      assert.equal(recovered.members.length, 6);
      current = next;
      accepted = recovered;
      members[0] = { socket: current, accepted };
    });
    await check('refresh resume keeps member identity and changes only that members RTC generation', async () => {
      const previous = accepted;
      const next = await pending();
      accepted = await resume(next, previous.resumeToken, true);
      assert.equal(accepted.memberId, previous.memberId);
      for (const member of accepted.members) {
        const before = previous.members.find(item => item.memberId === member.memberId);
        assert.ok(before);
        assert.equal(member.rtcGeneration === before.rtcGeneration, member.memberId !== accepted.memberId);
      }
      current = next;
      members[0] = { socket: current, accepted };
      report.resume = { memberCount: accepted.members.length, checks: 5, tokenLogged: false,
        boundary: 'Real signed local Pages/DO/WS, finite immediate cases. Deterministic races and real hour are separate.' };
    });
  } finally {
    for (const member of members) await leave(member.socket);
  }
  assert.equal((await connect(base, credential, code)).status, 410);
}
