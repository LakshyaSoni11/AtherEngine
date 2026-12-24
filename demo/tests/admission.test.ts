import { describe, expect, it } from 'vitest';
import { issueAdmissionToken, verifyAdmissionToken } from '../src/gate/admission';

describe('admission tokens', () => {
  it('round-trips claims and rejects tampered or expired tokens', () => {
    const token = issueAdmissionToken('user-1', 'event-1', 60);
    expect(verifyAdmissionToken(token)).toMatchObject({ sub: 'user-1', eventId: 'event-1' });
    expect(() => verifyAdmissionToken(`${token}x`)).toThrow();
    expect(() => verifyAdmissionToken(issueAdmissionToken('user-1', 'event-1', -10))).toThrow();
  });
});
