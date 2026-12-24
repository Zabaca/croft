# BUN_UNSUPPORTED: this Bun does not let the test kit hide your secrets

`build()` of `@zabaca/croft/test` swaps the environment under an asset's code, so that it reads the test's values and
never a real key. Before it runs any of that code it checks that the swap holds. This error says it did not: a Bun
that changed what can be done with `process.env`. Nothing was built and no asset code ran.

Only the test kit is affected.

What to do: run the tests on a Bun croft was tested on (the hint gives the install command; details.tested), or on a
newer croft. Tell the user which Bun this was (details.bun).
