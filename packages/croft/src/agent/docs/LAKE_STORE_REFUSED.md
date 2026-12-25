# LAKE_STORE_REFUSED: the lake's store refused to let croft at a file

The catalog answered and the store said no to reading, listing, writing or deleting in the lake's folder (HTTP 401 or
403, or 400 for a session token past its time), or, for a local lake, the user croft runs as may not open a file of its
data folder. details.path is what was asked for and details.status the store's answer. A command that writes uses the
writer's bucket key, one that only reads uses the read-only key. croft changed nothing in the step that met it, and
trying again will not change the answer.

The usual causes: a key that expired or was revoked or replaced (the secrets still hold the old one), a key or bucket
policy that lost a right, and a machine whose clock is more than a few minutes off.

What to do (a key and what it may do are the user's to change):
- `croft doctor` reads the folder with the read-only key and says whether that one works.
- Ask the user to check the key this command uses: it must list and read the lake's folder, and the writer's must also
  write and delete there (croft docs lake). Never print a secret to look at it.
- Then run the command again.

Before a lake is first made, and when the lake is attached, a refusal is LAKE_ATTACH_FAILED (croft docs
LAKE_ATTACH_FAILED); a refusal met by croft backup is LAKE_BACKUP_FAILED.
