# The offline guard

R8.T1 asks for `pnpm test && pnpm smoke` green **with no network**. This is how
that claim is checked, so anyone can repeat it:

```
NODE_OPTIONS="--require ./.offline/guard.cjs" pnpm test
NODE_OPTIONS="--require ./.offline/guard.cjs" pnpm smoke
```

`guard.cjs` throws on any outbound connection whose host is not loopback, and
leaves loopback alone. That distinction is deliberate rather than lenient:

- The suite runs **real** HTTP stub servers on `127.0.0.1` — that is how the
  backend-resolution, console and adapter tests work — and the operator console
  binds there. A blanket socket ban would be testing the guard, not the repo.
- The local model servers are on loopback too. "Offline" for this project means
  *no external service in the compute path*, which is exactly run-2 locked
  decision 9. It has never meant "no sockets".

So a green run under this guard says: nothing in the suite or the smoke script
reaches a host outside this machine. Anything that tries throws
`OFFLINE GUARD: … tried to reach <host>` and fails loudly rather than hanging on
a timeout.

**What it does not cover.** `pnpm fetch:benchmark` and `pnpm fetch:oparl`
deliberately *do* use the network — they acquire documents, which locked
decision 8 permits and R2/R3 require. Both are excluded from the suite and both
are idempotent, so once their artefacts are on disk everything downstream is
offline. `pnpm reset` keeps those artefacts for this reason.
