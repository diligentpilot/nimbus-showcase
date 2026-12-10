import { describe, expect, it } from 'vitest';
import { checkConfirm, checkEmail, checkName, checkPassword, compact, strength } from './validation';

describe('auth validation', () => {
  it('checks email', () => {
    expect(checkEmail('')).toMatch(/Enter your email/);
    expect(checkEmail('priya')).toMatch(/valid email/);
    expect(checkEmail('a@b')).toMatch(/valid email/);
    expect(checkEmail(' priya@sharmacooling.example ')).toBe('');
  });
  it('checks password rules', () => {
    expect(checkPassword('')).not.toBe('');
    expect(checkPassword('short1')).toMatch(/at least 8/);
    expect(checkPassword('onlyletters')).toMatch(/number/);
    expect(checkPassword('letters123')).toBe('');
  });
  it('checks name and confirm', () => {
    expect(checkName('A')).not.toBe('');
    expect(checkName('Priya')).toBe('');
    expect(checkConfirm('abc12345', 'abc1234')).toMatch(/do not match/);
    expect(checkConfirm('abc12345', 'abc12345')).toBe('');
  });
  it('compact drops empty messages and strength grades', () => {
    expect(compact({ a: '', b: 'x' })).toEqual({ b: 'x' });
    expect(strength('abc')).toBe('weak');
    expect(strength('abcdefg1')).toBe('fair');
    expect(strength('Abcdefghij1!')).toBe('strong');
  });
});
