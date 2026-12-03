# mini-circuit-break

A dependency-free circuit breaker for JavaScript with half-open probing: after a cooldown it lets a small number of trial calls through before restoring full traffic.

```js
import { CircuitBreaker, CircuitOpenError, State } from 'mini-circuit-break';

const breaker = new CircuitBreaker({
  failureThreshold: 3,
  successThreshold: 2,
  cooldownMs: 5000,
});

try {
  const user = await breaker.execute(() => fetchUser(id));
  console.log(user);
} catch (error) {
  if (error instanceof CircuitOpenError) {
    console.log('circuit is open, failing fast');
  } else {
    console.log('downstream call failed', error);
  }
}

console.log(breaker.state); // 'closed' | 'open' | 'half_open'
```

## Why this exists

A plain retry loop keeps hammering a dependency that is already down, which makes recovery slower and wastes callers' time. A circuit breaker fails fast instead. The half-open phase is the part that is usually missing or hand-rolled badly: when the cooldown expires you do not want to instantly send full traffic at a dependency that may still be broken. This library admits trial calls one at a time in half-open, closes the circuit only after `successThreshold` consecutive successes, and re-opens on the first failed probe, restarting the cooldown from that moment.

The trade-off is deliberate: the breaker is per-instance and in-memory. There is no shared state between processes, no metrics export, and no background timers. State transitions happen lazily on the next call, which keeps the library small and makes it trivial to test. If you need cluster-wide state, put a shared store behind your own wrapper.

## The awkward edge

Time is injected through the `now` option, and the default is `Date.now`. In tests you must pass a fake clock, otherwise cooldown behaviour depends on wall-clock time and the tests become flaky. Constructing a breaker with `cooldownMs: 0` makes every open circuit immediately eligible for a half-open probe, which is occasionally useful but easy to do by accident.

`canRequest()` reports whether a call *would* be permitted; it does not consume a half-open probe slot. Only `execute()` drives state transitions.

## API

- `new CircuitBreaker(options?)` — `options.failureThreshold` (default 5), `options.successThreshold` (default 2), `options.cooldownMs` (default 1000), `options.now` (default `Date.now`).
- `breaker.state` — one of `State.CLOSED`, `State.OPEN`, `State.HALF_OPEN`.
- `breaker.failureCount` / `breaker.successCount` — consecutive counts in the current window.
- `breaker.canRequest()` — boolean, does not mutate state.
- `breaker.execute(fn)` — runs `fn`, updates state, returns its result or rethrows its error. Throws `CircuitOpenError` when the circuit is open.
- `breaker.reset()` — returns to a clean closed state.
- `State` — frozen object with `CLOSED`, `OPEN`, `HALF_OPEN`.
- `CircuitOpenError` — `Error` subclass thrown on rejected calls.

## Tests

```
node --test
```
