import test from 'node:test';
import assert from 'node:assert/strict';
import { getJwtSecret } from './auth';

const DEV_DEFAULT = 'warden-local-development-secret-change-me-2026';

function withEnv(env: { NODE_ENV?: string; JWT_SECRET?: string | undefined }, fn: () => void): void {
  const prevEnv = process.env.NODE_ENV;
  const prevSecret = process.env.JWT_SECRET;
  try {
    if (env.NODE_ENV === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = env.NODE_ENV;
    }
    if (env.JWT_SECRET === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = env.JWT_SECRET;
    }
    fn();
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
}

test('production throws when JWT_SECRET is missing', () => {
  withEnv({ NODE_ENV: 'production', JWT_SECRET: undefined }, () => {
    assert.throws(() => getJwtSecret(), /JWT_SECRET is required in production/);
  });
});

test('production throws when JWT_SECRET is shorter than 32 characters', () => {
  withEnv({ NODE_ENV: 'production', JWT_SECRET: 'too-short' }, () => {
    assert.throws(() => getJwtSecret(), /JWT_SECRET is required in production/);
  });
});

test('production accepts an explicit 32+ character secret', () => {
  const secret = 'production-jwt-secret-32-chars-ok!!';
  withEnv({ NODE_ENV: 'production', JWT_SECRET: secret }, () => {
    assert.equal(getJwtSecret(), secret);
  });
});

test('non-production uses the labeled dev-only default when JWT_SECRET is unset', () => {
  withEnv({ NODE_ENV: 'development', JWT_SECRET: undefined }, () => {
    assert.equal(getJwtSecret(), DEV_DEFAULT);
  });
});
