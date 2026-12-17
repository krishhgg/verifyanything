# Verification: REJECT
- The new await sits between the inFlight check and inFlight.set. Three concurrent getOrLoad calls on one key ran the loader 3 times, so stampede protection is broken.
- Jitter uses Math.random, which is unseeded. `npm test` failed in 3 of 8 runs.
- The existing test was loosened (ttl and steps changed) and still flakes. No tests were added for preCheck or jitter.
- Effective TTL is shortened by up to 60%, which changes behavior.
