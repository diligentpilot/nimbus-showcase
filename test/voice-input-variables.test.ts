import { describe, it, expect } from 'vitest';
import { pickVariables } from '../src/channels/sarvam.js';
import { validateProfileInput } from '../src/voice/profiles.js';

const base = { name: 'Laxmi', appId: 'app_1', appVersion: 3, connectionId: 'c1', agentPhoneNumber: '+918012345678' };

describe('per-profile input variables', () => {
  it('keeps only the listed variables; null or unset keeps all', () => {
    const v = { user_name: 'Asha', company: 'X', objective: 'Hi' };
    expect(pickVariables(v, ['user_name'])).toEqual({ user_name: 'Asha' });
    expect(pickVariables(v, ['user_name', 'nope'])).toEqual({ user_name: 'Asha' });
    expect(pickVariables(v, [])).toEqual({});
    expect(pickVariables(v, null)).toEqual(v);
    expect(pickVariables(v, undefined)).toEqual(v);
  });
  it('validates names and de-duplicates', () => {
    const ok = validateProfileInput({ ...base, inputVariables: ['user_name', ' user_name ', 'company'] });
    expect(ok.ok && ok.value.inputVariables).toEqual(['user_name', 'company']);
    const none = validateProfileInput(base);
    expect(none.ok && none.value.inputVariables).toBeNull();
    const bad = validateProfileInput({ ...base, inputVariables: ['ok_name', 'bad name!', '1abc'] });
    expect(bad.ok).toBe(false);
  });
});
