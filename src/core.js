/**
 * Circuit breaker states. Kept as a frozen object rather than a TypeScript enum
 * because this module ships as plain ESM JavaScript; a frozen object gives the
 * same named-constant ergonomics without a build step.
 */
export const State = Object.freeze({
  CLOSED: 'closed',
  OPEN: 'open',
  HALF_OPEN: 'half_open',
});

/**
 * A circuit breaker that protects a downstream dependency by failing fast once
 * the dependency looks unhealthy, then probing it cautiously before restoring
 * normal traffic.
 *
 * The half-open state is the interesting one: after the cooldown elapses we let
 * through a fixed number of trial calls. If all of them succeed we close the
 * circuit; the first failure re-opens it and restarts the cooldown. This keeps a
 * recovering-but-flaky dependency from being slammed with full traffic the
 * instant the cooldown expires.
 *
 * Time is injected via `now` so behaviour is deterministic under test. The
 * default clock uses Date.now.
 */
export class CircuitBreaker {
  /**
   * @param {object} [options]
   * @param {number} [options.failureThreshold=5] Consecutive failures in the
   *   closed state required to trip the breaker open.
   * @param {number} [options.successThreshold=2] Consecutive successes in the
   *   half-open state required to close the circuit again.
   * @param {number} [options.cooldownMs=1000] How long the circuit stays open
   *   before a half-open probe is allowed.
   * @param {() => number} [options.now] Clock returning milliseconds. Injecting
   *   this is the only way to make cooldown behaviour testable without sleeping.
   */
  constructor(options = {}) {
    const {
      failureThreshold = 5,
      successThreshold = 2,
      cooldownMs = 1000,
      now = () => Date.now(),
    } = options;

    assertPositiveInteger(failureThreshold, 'failureThreshold');
    assertPositiveInteger(successThreshold, 'successThreshold');
    assertNonNegativeNumber(cooldownMs, 'cooldownMs');
    if (typeof now !== 'function') {
      throw new TypeError('now must be a function returning a number');
    }

    this.failureThreshold = failureThreshold;
    this.successThreshold = successThreshold;
    this.cooldownMs = cooldownMs;
    this._now = now;

    this._state = State.CLOSED;
    this._failures = 0;
    this._successes = 0;
    this._openedAt = 0;
  }

  get state() {
    return this._state;
  }

  /**
   * Number of consecutive failures observed in the closed state. Exposed so
   * callers can build metrics without reaching into private fields.
   */
  get failureCount() {
    return this._failures;
  }

  /**
   * Number of consecutive successes observed in the half-open state.
   */
  get successCount() {
    return this._successes;
  }

  /**
   * Whether a call would currently be permitted, without running it. Useful for
   * routing or metrics. Note this does not consume a half-open probe slot; use
   * `execute` for that.
   *
   * @returns {boolean}
   */
  canRequest() {
    if (this._state === State.CLOSED) return true;
    if (this._state === State.OPEN) {
      return this._now() - this._openedAt >= this.cooldownMs;
    }
    // HALF_OPEN: probes are unlimited in count here; the breaker only closes
    // once successThreshold consecutive successes have been seen, and any
    // failure re-opens immediately.
    return true;
  }

  /**
   * Run `fn` under the breaker.
   *
   * If the circuit is open and the cooldown has not elapsed, the call is
   * rejected with a CircuitOpenError and `fn` is never invoked. Otherwise `fn`
   * runs and the result is used to update the breaker state.
   *
   * @template T
   * @param {() => T | Promise<T>} fn
   * @returns {Promise<T>}
   */
  async execute(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('execute expects a function');
    }

    if (!this._mayAttempt()) {
      throw new CircuitOpenError(
        `circuit is open; retry after ${this._remainingCooldown()}ms`,
      );
    }

    try {
      const result = await fn();
      this._onSuccess();
      return result;
    } catch (error) {
      this._onFailure();
      throw error;
    }
  }

  /**
   * Reset the breaker to its initial closed state. Intended for operator
   * intervention (for example after a manual deploy) rather than automatic use.
   */
  reset() {
    this._state = State.CLOSED;
    this._failures = 0;
    this._successes = 0;
    this._openedAt = 0;
  }

  _mayAttempt() {
    if (this._state === State.CLOSED) return true;
    if (this._state === State.HALF_OPEN) return true;
    // OPEN: only permit an attempt once the cooldown has elapsed. The state
    // transition to HALF_OPEN happens here, on the first permitted attempt,
    // rather than in a timer, so no background work is needed.
    if (this._now() - this._openedAt >= this.cooldownMs) {
      this._state = State.HALF_OPEN;
      // Entering half-open resets the success tally so a stale count from a
      // previous half-open window cannot close the circuit prematurely.
      this._successes = 0;
      return true;
    }
    return false;
  }

  _onSuccess() {
    if (this._state === State.HALF_OPEN) {
      this._successes += 1;
      if (this._successes >= this.successThreshold) {
        this._state = State.CLOSED;
        this._failures = 0;
        this._successes = 0;
      }
      return;
    }
    // CLOSED: a success clears the failure streak.
    this._failures = 0;
  }

  _onFailure() {
    if (this._state === State.HALF_OPEN) {
      // A single failed probe is enough to distrust the dependency again.
      this._trip();
      return;
    }
    // CLOSED: count consecutive failures and trip once the threshold is met.
    this._failures += 1;
    if (this._failures >= this.failureThreshold) {
      this._trip();
    }
  }

  _trip() {
    this._state = State.OPEN;
    this._openedAt = this._now();
    this._failures = 0;
    this._successes = 0;
  }

  _remainingCooldown() {
    const elapsed = this._now() - this._openedAt;
    const remaining = this.cooldownMs - elapsed;
    return remaining > 0 ? remaining : 0;
  }
}

/**
 * Thrown when a call is rejected because the circuit is open. Callers can
 * distinguish rejection from a downstream failure by checking for this type.
 */
export class CircuitOpenError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CircuitOpenError';
  }
}

function assertPositiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}

function assertNonNegativeNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative finite number`);
  }
}
