# Optional Fleet backend

Default execution uses the public SDK Docker/OpenTofu target. Fleet is an
alternative for your own compatible control plane and enrolled workers; this
checkout does not bundle the private Fleet service.

Copy `config.fleet.example.json`. Set `execution: "fleet"`, your target repo/branch,
control-plane URL and private credential file, advertised immutable Node image and
direct-command profile, resource limits, and a specific private coordinator IPv4
reachable by workers. Remote control planes require HTTPS; loopback HTTP is
accepted. The transient gateway uses trusted private-network HTTP and scoped auth.

Configure a read-only grant selected by the `credential_scope` job tag:

```text
--shared-dir factory-credentials=factory-credentials:/PRIVATE/CREDENTIAL-ROOT:ro:job-tag=credential_scope
```

`fleet.gatewayCredential.capability` identifies that grant; `guestDirectory` is
its container mount. The trusted `provision` command receives `put LOCAL_DIRECTORY
SCOPE` before submission and `remove SCOPE` after gateway closure. Preserve 0700
directories, 0600 files and the exact job owner marker on every eligible worker.
No credential bytes belong in JobRequests.

For an operator-mounted filesystem, use Node with `scripts/provision-credential.mjs
/PRIVATE/CREDENTIAL-ROOT`; create the root with mode 0700. Remote authenticated
copiers can implement the same interface. Provisioning failure stops submission
without choosing a fallback. Provider/GitHub credentials stay in the coordinator.

Direct-command Docker requests declare resources. Accepted output requires exact
image/runtime identity and reservations, paginated lifecycle events through
cleanup, and fresh runtime/ledger absence. Model claims cannot establish cleanup.
These are trusted-workload containers, not a hostile multi-tenant guarantee.

Reconcile exact recorded job/lease identities after interruption. Only pending
work can be cancelled; accepted work is bounded by its Fleet timeout. The app
selects no physical host or static workload label.
