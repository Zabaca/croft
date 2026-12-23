# SOURCE_UNAVAILABLE: the asset's code said its source does not answer

Asset code called fail("SOURCE_UNAVAILABLE", message). It is for a source the code reaches without ctx.http (a
client library, a database, a command), where croft cannot tell a source that is down from a mistake in the code:
without it, such an error is ASSET_CODE_ERROR. A request made with ctx.http needs none of this: it fails with
HTTP_ERROR by itself.

The step is attempted again like any retryable failure (after 30 s, then 2 min). Nothing was written, and the
cursor did not move. On an ingest with allowFailure: true whose table has an earlier good load, the run goes on
with that data (croft docs SOURCE_FAILED).

Say it only when the source did not answer or refused, not when what it answered is wrong:

  try {
    rows = await client.listInvoices();
  } catch (e) {
    if (e instanceof ConnectionError) fail("SOURCE_UNAVAILABLE", `the billing API did not answer: ${e.message}`);
    throw e;
  }

What to do: croft logs <asset> --failed, check the source, then croft run <asset>.
