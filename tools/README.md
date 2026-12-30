# Moving the triggers here

`ops-import.mjs` adds the triggers, runs, tenants and repository marks that the backend exported from Firestore. Only an operator runs it. It needs three things that are nowhere in this repository: the export, the importer's private service key, and an owner's signature.

**The export has every trigger's secret and the payload of every waiting run in it.** Keep it on an encrypted disk, and delete it with the last step.

1. Post a flips value with `POST /contribute/commit` and all routes of triggers (`TRIGGER_ROUTES` in `src/triggers/import.ts`) `frozen`. Wait 60 seconds, so that no Worker and no backend still has the value before it.
2. Export, in the backend's repository: `npm run ops-export -- --out=ops.jsonl`.
3. Print the manifest: `node tools/ops-import.mjs manifest --origin https://api.staging.immediately.run --iss https://staging.immediately.run/_identity --env staging --file ops.jsonl > manifest.json`.
4. An owner looks at it and signs it: `ssh-keygen -Y sign -n ir-manifest -f <key> manifest.json`. It is good for a day.
5. Import: `node tools/ops-import.mjs run` with the same options, and `--manifest manifest.json --key importer.jwk --api-key api.public.jwk`.
6. Do step 5 again. It must say `"added": 0`, `"conflictCount": 0` and `"whole": true`. That is the check that everything arrived.
7. Post the value with the routes `local`. Triggers don't go back after that.
8. Delete `ops.jsonl`, and take the importer's key out of `IMPORTER_SERVICE_KEYS`.

A run that was leased when the routes froze stays leased, and its runner reports to the new place. If it runs out while they are frozen, it ends or is queued again like any other.

A row that is here already is never changed. One that differs is a `conflict`, and nothing of it is written.
