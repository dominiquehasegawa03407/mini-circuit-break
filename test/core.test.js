import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CircuitBreaker, CircuitOpenError, State } from '../src/index.js';

/**
 * A controllable clock. Tests advance it explicitly so no test ever depends on
 * wall-clock time or sleeps.
 */
function fakeClock(start = 0) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
  };
}

// Convenience: a function that always resolves.
const ok = (value) => () => Promise.resolve(value);
// Convenience: a function that always rejects.
const fail = (message = 'boom') => () => Promise.reject(new Error(message));

test('starts closed and allows requests', () => {
  const breaker = new CircuitBreaker();
  assert.equal(breaker.state, State.CLOSED);
  assert.equal(breaker.canRequest(), true);
});

test('passes through a successful call and returns its value', async () => {
  const breaker = new CircuitBreaker();
  const value = await breaker.execute(ok(42));
  assert.equal(value, 42);
  assert.equal(breaker.state, State.CLOSED);
  assert.equal(breaker.failureCount, 0);
});

test('rethrows downstream errors without tripping before the threshold', async () => {
  const breaker = new CircuitBreaker({ failureThreshold: 3 });
  await assert.rejects(breaker.execute(fail('nope')), /nope/);
  assert.equal(breaker.state, State.CLOSED);
  assert.equal(breaker.failureCount, 1);
});

test('trips open after consecutive failures reach the threshold', async () => {
  const breaker = new CircuitBreaker({ failureThreshold: 3 });
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(breaker.execute(fail()), /boom/);
  }
  assert.equal(breaker.state, State.OPEN);
});

test('a success resets the consecutive failure count', async () => {
  const breaker = new CircuitBreaker({ failureThreshold: 3 });
  await assert.rejects(breaker.execute(fail()), /boom/);
  await assert.rejects(breaker.execute(fail()), /boom/);
  await breaker.execute(ok('fine'));
  assert.equal(breaker.failureCount, 0);
  // Two more failures should not trip, since the streak restarted.
  await assert.rejects(breaker.execute(fail()), /boom/);
  await assert.rejects(breaker.execute(fail()), /boom/);
  assert.equal(breaker.state, State.CLOSED);
});

test('open circuit rejects without invoking the function', async () => {
  const clock = fakeClock();
  const breaker = new CircuitBreaker({
    failureThreshold: 1,
    cooldownMs: 100,
    now: clock.now,
  });
  await assert.rejects(breaker.execute(fail()), /boom/);
  assert.equal(breaker.state, State.OPEN);

  let invoked = false;
  await assert.rejects(
    breaker.execute(() => {
      invoked = true;
      return Promise.resolve('never');
    }),
    CircuitOpenError,
  );
  assert.equal(invoked, false);
  assert.equal(breaker.canRequest(), false);
});

test('transitions to half-open once the cooldown elapses', async () => {
  const clock = fakeClock();
  const breaker = new CircuitBreaker({
    failureThreshold: 1,
    cooldownMs: 100,
    now: clock.now,
  });
  await assert.rejects(breaker.execute(fail()), /boom/);
  assert.equal(breaker.state, State.OPEN);

  clock.advance(99);
  assert.equal(breaker.canRequest(), false);
  await assert.rejects(breaker.execute(ok('x')), CircuitOpenError);
  assert.equal(breaker.state, State.OPEN);

  clock.advance(1);
  assert.equal(breaker.canRequest(), true);
  await breaker.execute(ok('x'));
  assert.equal(breaker.state, State.HALF_OPEN);
});

test('closes after successThreshold consecutive half-open successes', async () => {
  const clock = fakeClock();
  const breaker = new CircuitBreaker({
    failureThreshold: 1,
    successThreshold: 2,
    cooldownMs: 50,
    now: clock.now,
  });
  await assert.rejects(breaker.execute(fail()), /boom/);
  clock.advance(50);

  await breaker.execute(ok('a'));
  assert.equal(breaker.state, State.HALF_OPEN);
  assert.equal(breaker.successCount, 1);

  await breaker.execute(ok('b'));
  assert.equal(breaker.state, State.CLOSED);
  assert.equal(breaker.successCount, 0);
});

test('a single half-open failure re-opens and restarts the cooldown', async () => {
  const clock = fakeClock();
  const breaker = new CircuitBreaker({
    failureThreshold: 1,
    successThreshold: 3,
    cooldownMs: 50,
    now: clock.now,
  });
  await assert.rejects(breaker.execute(fail()), /boom/);
  clock.advance(50);

  await breaker.execute(ok('a'));
  assert.equal(breaker.state, State.HALF_OPEN);

  await assert.rejects(breaker.execute(fail('still bad')), /still bad/);
  assert.equal(breaker.state, State.OPEN);
  assert.equal(breaker.canRequest(), false);

  // The cooldown restarted from the moment of the failed probe.
  clock.advance(49);
  assert.equal(breaker.canRequest(), false);
  clock.advance(1);
  assert.equal(breaker.canRequest(), true);
  await breaker.execute(ok('b'));
  assert.equal(breaker.state, State.HALF_OPEN);
});

test('half-open success count resets when re-entering half-open', async () => {
  const clock = fakeClock();
  const breaker = new CircuitBreaker({
    failureThreshold: 1,
    successThreshold: 2,
    cooldownMs: 10,
    now: clock.now,
  });
  await assert.rejects(breaker.execute(fail()), /boom/);
  clock.advance(10);
  await breaker.execute(ok('a'));
  assert.equal(breaker.successCount, 1);

  // Fail a probe, then wait out the cooldown again. The stale success from the
  // previous half-open window must not count toward closing the circuit.
  await assert.rejects(breaker.execute(fail()), /boom/);
  clock.advance(10);
  await breaker.execute(ok('b'));
  assert.equal(breaker.state, State.HALF_OPEN);
  assert.equal(breaker.successCount, 1);
});

test('reset returns the breaker to a clean closed state', async () => {
  const clock = fakeClock();
  const breaker = new CircuitBreaker({
    failureThreshold: 1,
    cooldownMs: 100,
    now: clock.now,
  });
  await assert.rejects(breaker.execute(fail()), /boom/);
  assert.equal(breaker.state, State.OPEN);
  breaker.reset();
  assert.equal(breaker.state, State.CLOSED);
  assert.equal(breaker.failureCount, 0);
  assert.equal(breaker.successCount, 0);
  assert.equal(breaker.canRequest(), true);
});

test('execute rejects non-function input', async () => {
  const breaker = new CircuitBreaker();
  await assert.rejects(breaker.execute(123), TypeError);
});

test('constructor validates its numeric options', () => {
  assert.throws(() => new CircuitBreaker({ failureThreshold: 0 }), RangeError);
  assert.throws(() => new CircuitBreaker({ failureThreshold: 1.5 }), RangeError);
  assert.throws(() => new CircuitBreaker({ successThreshold: -1 }), RangeError);
  assert.throws(() => new CircuitBreaker({ cooldownMs: -5 }), RangeError);
  assert.throws(() => new CircuitBreaker({ cooldownMs: Infinity }), RangeError);
  assert.throws(() => new CircuitBreaker({ now: 42 }), TypeError);
});

test('CircuitOpenError is an Error with a stable name', () => {
  const error = new CircuitOpenError('closed');
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'CircuitOpenError');
  assert.equal(error.message, 'closed');
});
