# Local Stripe checkout

Run from the server directory with NODE_ENV=development, a local PostgreSQL DATABASE_URL, a Stripe sandbox secret key in STRIPE_SECRET_KEY and a CLIENT_ORIGIN matching the local client. Set the client VITE_API_URL to http://127.0.0.1:3001 or the selected PORT. Keep credentials outside version control.

Start one of these commands in place of the regular dev API for payment tests. The launcher binds to loopback, reads the signing secret into process memory and starts the Express routes. It does not run the scheduled reconciliation worker or a file watcher.

- **npm run dev:stripe** starts Stripe CLI forwarding for checkout completion, delayed success, delayed failure and expiration. Install the official CLI through an approved channel. When the CLI exits the API exits too.
- **npm run dev:stripe -- --pull** runs without the CLI. It queries sandbox events every four seconds, matching the session and booking in the local database, then posts them to /api/stripe/webhook with an ephemeral local test signature. This exercises the webhook handler and accounting logic. It cannot verify external routing or Stripe-issued signatures.
- Add **--replay-day** to the pull command to replay the previous 24 hours on startup. Otherwise the startup window is five minutes. Replays can create missing payments for matching sandbox sessions. Use a disposable database.

Check the sandbox label before submitting any card. Verify the return page reaches Payment received, then reopen the quote to check the paid balance. A locally relayed event logs its type and HTTP status. Compare the sandbox session and intent against the database separately from the read-only payments:reconcile command. The latter checks internal consistency only.

Production and shared staging must use their own HTTPS endpoint, endpoint-specific signing secret and normal server process. Never deploy this development launcher.
